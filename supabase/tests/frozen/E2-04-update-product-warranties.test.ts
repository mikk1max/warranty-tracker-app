import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Field = { field: string; message?: string };
type Warranty = { type: string; period_months: number; expiry_date: string; terms: string | null };
type WarrantyRow = Warranty & { warranty_id: number; product_id: number };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E2-04 update_product: warranty recalculation and commercial merge', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const register = async (uid: string, over: Record<string, unknown> = {}, now: string = NOW) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: {
        brand: 'Sony',
        model: 'WH-1000XM5',
        purchase_date: '2026-01-15',
        receipt_path: `${uid}/receipt.jpg`,
        ...over,
      },
      p_now: now,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const update = (uid: string, id: number, p: unknown, now: string = NOW) =>
    db.asUser(uid).rpc('update_product', { p_product_id: id, p, p_now: now });

  const fieldNames = (res: any): string[] => ((res?.fields ?? []) as Field[]).map((f) => f.field);
  const byType = <T extends { type: string }>(ws: T[] | undefined, type: string) =>
    (ws ?? []).find((w) => w.type === type);

  const warrantyRows = async (productId: number) =>
    rows<WarrantyRow>(
      await db.query(
        `SELECT warranty_id::int AS warranty_id, product_id::int AS product_id, type, period_months,
                to_char(expiry_date, 'YYYY-MM-DD') AS expiry_date, terms
         FROM public.warranty_records WHERE product_id = $1 ORDER BY type`,
        [productId],
      ),
    );

  const row = async (productId: number, type: string) => byType(await warrantyRows(productId), type);

  const productRow = async (id: number) =>
    rows<Record<string, any>>(
      await db.query(
        `SELECT brand, model, serial_number, store_name, to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date
         FROM public.products WHERE product_id = $1`,
        [id],
      ),
    )[0];

  const logCount = async (uid: string, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs WHERE user_id = $1::uuid AND flow = 'FLOW_7' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  const expectValid = async (id: number, p: unknown, now: string = NOW) => {
    const res = await update(userA, id, p, now);
    expect(res).toMatchObject({ ok: true });
    expect(Array.isArray(res.warranties)).toBe(true);
    return res as { ok: true; product: Record<string, any>; warranties: Warranty[] };
  };

  const expectInvalid = async (id: number, p: unknown, field: string, now: string = NOW) => {
    const productBefore = await productRow(id);
    const warrantiesBefore = await warrantyRows(id);
    const logsBefore = await logCount(userA, 'VALIDATION_ERROR');
    const res = await update(userA, id, p, now);
    expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(fieldNames(res)).toContain(field);
    expect(await productRow(id)).toEqual(productBefore);
    expect(await warrantyRows(id)).toEqual(warrantiesBefore);
    expect(await logCount(userA, 'VALIDATION_ERROR')).toBe(logsBefore + 1);
    return res;
  };

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  describe('response shape', () => {
    it('returns warranties as [{type, period_months, expiry_date, terms}]', async () => {
      const id = await register(userA, { commercial_period_months: 36, commercial_terms: 'Door-to-door' });
      const res = await expectValid(id, { brand: 'Bose' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({
        type: 'statutory',
        period_months: 24,
        expiry_date: '2028-01-15',
        terms: null,
      });
      expect(byType(res.warranties, 'commercial')).toMatchObject({
        type: 'commercial',
        period_months: 36,
        expiry_date: '2029-01-15',
        terms: 'Door-to-door',
      });
      expect(res.warranties.filter((w) => w.type === 'statutory')).toHaveLength(1);
      expect(res.warranties.filter((w) => w.type === 'commercial')).toHaveLength(1);
    });

    it('empty patch returns the current warranties unchanged', async () => {
      const id = await register(userA, { commercial_period_months: 12 });
      const before = await warrantyRows(id);
      const res = await expectValid(id, {});
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2028-01-15' });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 12, expiry_date: '2027-01-15', terms: null });
      expect(await warrantyRows(id)).toEqual(before);
    });

    it('response warranties match get_product afterwards', async () => {
      const id = await register(userA, { commercial_period_months: 18, commercial_terms: 'T' });
      const res = await expectValid(id, { purchase_date: '2025-11-30', commercial_period_months: 3 });
      const got = await db.asUser(userA).rpc('get_product', { p_product_id: id, p_now: NOW });
      expect(got).toMatchObject({ ok: true });
      for (const type of ['statutory', 'commercial']) {
        const a = byType(res.warranties, type)!;
        const b = byType(got.product.warranties as Warranty[], type)!;
        expect(a).toBeDefined();
        expect(b).toMatchObject({ period_months: a.period_months, expiry_date: a.expiry_date, terms: a.terms });
      }
    });
  });

  describe('purchase date change recalculates expiries', () => {
    it('changing only the purchase date recalculates statutory and commercial from period_months', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Keep me' });
      const res = await expectValid(id, { purchase_date: '2025-08-20' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2027-08-20', terms: null });
      expect(byType(res.warranties, 'commercial')).toMatchObject({
        period_months: 12,
        expiry_date: '2026-08-20',
        terms: 'Keep me',
      });
      expect(await row(id, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2027-08-20', terms: null });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 12, expiry_date: '2026-08-20', terms: 'Keep me' });
    });

    it('recalculates statutory when there is no commercial warranty and does not create one', async () => {
      const id = await register(userA);
      const res = await expectValid(id, { purchase_date: '2026-03-10' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2028-03-10' });
      expect(byType(res.warranties, 'commercial')).toBeUndefined();
      expect(await row(id, 'commercial')).toBeUndefined();
      expect(await row(id, 'statutory')).toMatchObject({ expiry_date: '2028-03-10' });
    });

    it('updates warranty records in place (warranty_id is preserved)', async () => {
      const id = await register(userA, { commercial_period_months: 6 });
      const before = await warrantyRows(id);
      await expectValid(id, { purchase_date: '2026-02-01' });
      const after = await warrantyRows(id);
      for (const type of ['statutory', 'commercial']) {
        expect(byType(after, type)!.warranty_id).toBe(byType(before, type)!.warranty_id);
      }
    });

    it('clamps to month end (31st + 1 month, 31st + 6 months)', async () => {
      const id = await register(userA, { commercial_period_months: 1 });
      const r1 = await expectValid(id, { purchase_date: '2026-01-31' });
      expect(byType(r1.warranties, 'commercial')).toMatchObject({ expiry_date: '2026-02-28' });
      expect(byType(r1.warranties, 'statutory')).toMatchObject({ expiry_date: '2028-01-31' });

      const r2 = await expectValid(id, { purchase_date: '2025-08-31', commercial_period_months: 6 });
      expect(byType(r2.warranties, 'commercial')).toMatchObject({ period_months: 6, expiry_date: '2026-02-28' });
      expect(byType(r2.warranties, 'statutory')).toMatchObject({ expiry_date: '2027-08-31' });
    });

    it('clamps into a leap February (2023-12-31 + 2 months = 2024-02-29)', async () => {
      const id = await register(userA, { commercial_period_months: 2 });
      const res = await expectValid(id, { purchase_date: '2023-12-31' });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ expiry_date: '2024-02-29' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2025-12-31' });
    });

    it('leap-day purchase: statutory clamps to Feb 28, 48 months lands on Feb 29', async () => {
      const id = await register(userA, { commercial_period_months: 48 });
      const res = await expectValid(id, { purchase_date: '2024-02-29' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2026-02-28' });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 48, expiry_date: '2028-02-29' });
      expect(await row(id, 'statutory')).toMatchObject({ expiry_date: '2026-02-28' });
    });

    it('purchase date today + 1 day is used for recalculation', async () => {
      const id = await register(userA, { commercial_period_months: 120 });
      const res = await expectValid(id, { purchase_date: '2026-06-16' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2028-06-16' });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ expiry_date: '2036-06-16' });
    });

    it('changing only another product field leaves expiry dates unchanged', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'X' });
      const before = await warrantyRows(id);
      await expectValid(id, { brand: 'Philips', store_name: 'Shop' });
      expect(await warrantyRows(id)).toEqual(before);
    });

    it('statutory period and terms are never changed', async () => {
      const id = await register(userA);
      await expectValid(id, { purchase_date: '2025-05-05', commercial_period_months: 60, commercial_terms: 'Only commercial' });
      expect(await row(id, 'statutory')).toMatchObject({ period_months: 24, terms: null, expiry_date: '2027-05-05' });
    });
  });

  describe('commercial period: create, update, remove', () => {
    it('a period creates a commercial warranty from the stored purchase date', async () => {
      const id = await register(userA);
      const res = await expectValid(id, { commercial_period_months: 18 });
      expect(byType(res.warranties, 'commercial')).toMatchObject({
        type: 'commercial',
        period_months: 18,
        expiry_date: '2027-07-15',
        terms: null,
      });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 18, expiry_date: '2027-07-15', terms: null });
      expect(await row(id, 'statutory')).toMatchObject({ expiry_date: '2028-01-15' });
    });

    it('a period with terms creates a commercial warranty with terms', async () => {
      const id = await register(userA);
      await expectValid(id, { commercial_period_months: 24, commercial_terms: 'Carry-in service' });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 24, expiry_date: '2028-01-15', terms: 'Carry-in service' });
    });

    it('a period together with a new purchase date uses the new date', async () => {
      const id = await register(userA);
      const res = await expectValid(id, { purchase_date: '2025-10-31', commercial_period_months: 4 });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 4, expiry_date: '2026-02-28' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2027-10-31' });
    });

    it('a new period updates the existing commercial warranty and keeps its terms', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Original terms' });
      const before = await row(id, 'commercial');
      const res = await expectValid(id, { commercial_period_months: 30 });
      expect(byType(res.warranties, 'commercial')).toMatchObject({
        period_months: 30,
        expiry_date: '2028-07-15',
        terms: 'Original terms',
      });
      const after = await row(id, 'commercial');
      expect(after).toMatchObject({ period_months: 30, expiry_date: '2028-07-15', terms: 'Original terms' });
      expect(after!.warranty_id).toBe(before!.warranty_id);
      expect((await warrantyRows(id)).filter((w) => w.type === 'commercial')).toHaveLength(1);
    });

    it('null period removes the commercial warranty together with its terms; statutory stays', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Gone' });
      const res = await expectValid(id, { commercial_period_months: null });
      expect(byType(res.warranties, 'commercial')).toBeUndefined();
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2028-01-15' });
      expect(await row(id, 'commercial')).toBeUndefined();
      expect(await row(id, 'statutory')).toMatchObject({ expiry_date: '2028-01-15' });
    });

    it('null period with null terms also removes the commercial warranty', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Gone' });
      await expectValid(id, { commercial_period_months: null, commercial_terms: null });
      expect(await row(id, 'commercial')).toBeUndefined();
    });

    it('null period when there is no commercial warranty is a no-op', async () => {
      const id = await register(userA);
      const before = await warrantyRows(id);
      const res = await expectValid(id, { commercial_period_months: null });
      expect(byType(res.warranties, 'commercial')).toBeUndefined();
      expect(await warrantyRows(id)).toEqual(before);
    });

    it('removed commercial warranty can be added again', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Old' });
      await expectValid(id, { commercial_period_months: null });
      const res = await expectValid(id, { commercial_period_months: 6 });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 6, expiry_date: '2026-07-15', terms: null });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 6, terms: null });
    });

    it('repeating the same patch is idempotent (one commercial record, same values)', async () => {
      const id = await register(userA);
      const patch = { purchase_date: '2026-03-31', commercial_period_months: 11, commercial_terms: 'Same' };
      const r1 = await expectValid(id, patch);
      const r2 = await expectValid(id, patch);
      expect(byType(r2.warranties, 'commercial')).toMatchObject({ period_months: 11, expiry_date: '2027-02-28', terms: 'Same' });
      expect(byType(r2.warranties, 'commercial')).toMatchObject(byType(r1.warranties, 'commercial')!);
      const ws = await warrantyRows(id);
      expect(ws.filter((w) => w.type === 'commercial')).toHaveLength(1);
      expect(ws.filter((w) => w.type === 'statutory')).toHaveLength(1);
    });
  });

  describe('commercial terms merge', () => {
    it('terms alone update the terms of an existing commercial warranty and keep its period', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Old' });
      const res = await expectValid(id, { commercial_terms: 'New terms' });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 12, expiry_date: '2027-01-15', terms: 'New terms' });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 12, expiry_date: '2027-01-15', terms: 'New terms' });
    });

    it('terms alone add terms to an existing commercial warranty without terms', async () => {
      const id = await register(userA, { commercial_period_months: 12 });
      await expectValid(id, { commercial_terms: 'Added' });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 12, terms: 'Added' });
    });

    it('terms null removes terms but keeps the commercial warranty', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Old' });
      const res = await expectValid(id, { commercial_terms: null });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 12, expiry_date: '2027-01-15', terms: null });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 12, terms: null });
    });

    it('terms "" removes terms but keeps the commercial warranty', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Old' });
      const res = await expectValid(id, { commercial_terms: '' });
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 12, terms: null });
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 12, terms: null });
    });

    it('terms null or "" without any commercial warranty are accepted and change nothing', async () => {
      const id = await register(userA);
      const before = await warrantyRows(id);
      await expectValid(id, { commercial_terms: null });
      await expectValid(id, { commercial_terms: '' });
      expect(await warrantyRows(id)).toEqual(before);
    });

    it('terms of exactly 2000 characters are accepted', async () => {
      const id = await register(userA, { commercial_period_months: 12 });
      const t = 't'.repeat(2000);
      await expectValid(id, { commercial_terms: t });
      expect(await row(id, 'commercial')).toMatchObject({ terms: t });
    });

    it('terms without a period after the merge give VALIDATION_ERROR on commercial_terms', async () => {
      const id = await register(userA);
      await expectInvalid(id, { commercial_terms: 'No period' }, 'commercial_terms');
      expect(await row(id, 'commercial')).toBeUndefined();
    });

    it('terms together with period null give VALIDATION_ERROR and keep the commercial warranty', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Old' });
      await expectInvalid(id, { commercial_period_months: null, commercial_terms: 'New' }, 'commercial_terms');
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 12, terms: 'Old' });
    });

    it('an invalid period rejects the whole patch including the purchase date change', async () => {
      const id = await register(userA, { commercial_period_months: 12 });
      await expectInvalid(id, { purchase_date: '2025-01-01', commercial_period_months: 121 }, 'commercial_period_months');
      expect(await row(id, 'statutory')).toMatchObject({ expiry_date: '2028-01-15' });
    });

    it('an invalid product field rejects commercial changes too', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Old' });
      await expectInvalid(id, { brand: '', commercial_period_months: null }, 'brand');
      expect(await row(id, 'commercial')).toMatchObject({ period_months: 12, terms: 'Old' });
    });
  });

  describe('missing statutory warranty', () => {
    it('gives WARRANTY_NOT_FOUND, logs FLOW_7 and rolls back all changes', async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'C' });
      await db.query(`DELETE FROM public.warranty_records WHERE product_id = $1 AND type = 'statutory'`, [id]);
      const productBefore = await productRow(id);
      const warrantiesBefore = await warrantyRows(id);
      const logsBefore = await logCount(userA, 'WARRANTY_NOT_FOUND');
      const res = await update(userA, id, {
        brand: 'Changed',
        purchase_date: '2025-12-01',
        commercial_period_months: 24,
        commercial_terms: 'D',
      });
      expect(res).toMatchObject({ ok: false, code: 'WARRANTY_NOT_FOUND' });
      expect(await productRow(id)).toEqual(productBefore);
      expect(await warrantyRows(id)).toEqual(warrantiesBefore);
      expect(await logCount(userA, 'WARRANTY_NOT_FOUND')).toBe(logsBefore + 1);
    });

    it('gives WARRANTY_NOT_FOUND for a product without any warranty records and creates none', async () => {
      const id = await register(userA);
      await db.query(`DELETE FROM public.warranty_records WHERE product_id = $1`, [id]);
      const productBefore = await productRow(id);
      const res = await update(userA, id, { model: 'Other', commercial_period_months: 6 });
      expect(res).toMatchObject({ ok: false, code: 'WARRANTY_NOT_FOUND' });
      expect(await productRow(id)).toEqual(productBefore);
      expect(await warrantyRows(id)).toEqual([]);
    });
  });

  describe('ownership and isolation', () => {
    it("another user's product gives PRODUCT_NOT_FOUND and its warranties are unchanged", async () => {
      const id = await register(userA, { commercial_period_months: 12, commercial_terms: 'Mine' });
      const before = await warrantyRows(id);
      const logsBefore = await logCount(userB, 'PRODUCT_NOT_FOUND');
      const res = await update(userB, id, { purchase_date: '2025-01-01', commercial_period_months: null });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(res.warranties ?? null).toBeNull();
      expect(await warrantyRows(id)).toEqual(before);
      expect(await logCount(userB, 'PRODUCT_NOT_FOUND')).toBe(logsBefore + 1);
    });

    it('a non-existent product gives PRODUCT_NOT_FOUND', async () => {
      const res = await update(userA, 987654321, { commercial_period_months: 12 });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });

    it("user B cannot see or change user A's warranty records directly", async () => {
      const id = await register(userA, { commercial_period_months: 12 });
      const before = await warrantyRows(id);
      const seen = rows(
        await db.asUser(userB).query(`SELECT * FROM public.warranty_records WHERE product_id = $1`, [id]),
      );
      expect(seen).toHaveLength(0);
      try {
        await db.asUser(userB).query(`UPDATE public.warranty_records SET period_months = 99 WHERE product_id = $1`, [id]);
        await db.asUser(userB).query(`DELETE FROM public.warranty_records WHERE product_id = $1`, [id]);
      } catch {
        // a permission error is also acceptable
      }
      expect(await warrantyRows(id)).toEqual(before);
    });

    it('updating one product does not touch warranties of another product', async () => {
      const id1 = await register(userA, { commercial_period_months: 12 });
      const id2 = await register(userA, { commercial_period_months: 12 });
      const before2 = await warrantyRows(id2);
      await expectValid(id1, { purchase_date: '2025-07-07', commercial_period_months: null });
      expect(await warrantyRows(id2)).toEqual(before2);
    });
  });

  describe('unexpected errors', () => {
    it('a database failure while writing warranties gives TRANSACTION_FAILED and rolls back the product', async () => {
      const id = await register(userA, { commercial_period_months: 12 });
      const productBefore = await productRow(id);
      const warrantiesBefore = await warrantyRows(id);
      await db.query(`
        CREATE OR REPLACE FUNCTION public.e2_04_fail_warranty() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'simulated failure'; END $$
      `);
      await db.query(`
        CREATE TRIGGER e2_04_fail_warranty BEFORE INSERT OR UPDATE OR DELETE ON public.warranty_records
          FOR EACH ROW EXECUTE FUNCTION public.e2_04_fail_warranty()
      `);
      try {
        const logsBefore = await logCount(userA, 'TRANSACTION_FAILED');
        const res = await update(userA, id, { brand: 'Changed', purchase_date: '2025-09-09' });
        expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
        expect(await productRow(id)).toEqual(productBefore);
        expect(await warrantyRows(id)).toEqual(warrantiesBefore);
        expect(await logCount(userA, 'TRANSACTION_FAILED')).toBe(logsBefore + 1);
      } finally {
        await db.query(`DROP TRIGGER IF EXISTS e2_04_fail_warranty ON public.warranty_records`);
      }

      const ok = await expectValid(id, { brand: 'Changed', purchase_date: '2025-09-09' });
      expect(byType(ok.warranties, 'statutory')).toMatchObject({ expiry_date: '2027-09-09' });
      expect(byType(ok.warranties, 'commercial')).toMatchObject({ expiry_date: '2026-09-09' });
    });
  });
});
