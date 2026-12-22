import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Field = { field: string; message?: string };
type Warranty = { type: string; period_months: number; expiry_date: string };
type WarrantyRow = Warranty & { warranty_id: number; product_id: number; terms: string | null };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E2-02 register_product with warranties', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const base = (uid: string, over: Record<string, unknown> = {}) => ({
    brand: 'Sony',
    model: 'WH-1000XM5',
    purchase_date: '2026-01-15',
    receipt_path: `${uid}/receipt-1.jpg`,
    ...over,
  });

  const reg = (uid: string, p: Record<string, unknown>, now: string = NOW) =>
    db.asUser(uid).rpc('register_product', { p, p_now: now });

  const fieldNames = (res: any): string[] => ((res?.fields ?? []) as Field[]).map((f) => f.field);

  const byType = (ws: Warranty[] | undefined, type: string) => (ws ?? []).find((w) => w.type === type);

  const warrantyRows = async (productId: number) =>
    rows<WarrantyRow>(
      await db.query(
        `SELECT warranty_id::int AS warranty_id, product_id::int AS product_id, type, period_months,
                to_char(expiry_date, 'YYYY-MM-DD') AS expiry_date, terms
         FROM public.warranty_records WHERE product_id = $1`,
        [productId],
      ),
    );

  const count = async (sql: string, params: unknown[] = []) =>
    rows<{ n: number }>(await db.query(sql, params))[0].n;

  const productCount = () => count(`SELECT count(*)::int AS n FROM public.products`);
  const warrantyCount = () => count(`SELECT count(*)::int AS n FROM public.warranty_records`);
  const logCount = (uid: string, code: string) =>
    count(`SELECT count(*)::int AS n FROM public.error_logs WHERE user_id = $1 AND flow = 'FLOW_1' AND error_code = $2`, [
      uid,
      code,
    ]);

  const expectValid = async (uid: string, p: Record<string, unknown>, now: string = NOW) => {
    const res = await reg(uid, p, now);
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    expect(Array.isArray(res.warranties)).toBe(true);
    return res as { ok: true; product_id: number; warranties: Warranty[] };
  };

  const expectInvalid = async (uid: string, p: Record<string, unknown>, field: string) => {
    const productsBefore = await productCount();
    const warrantiesBefore = await warrantyCount();
    const logsBefore = await logCount(uid, 'VALIDATION_ERROR');
    const res = await reg(uid, p);
    expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(fieldNames(res)).toContain(field);
    expect(await productCount()).toBe(productsBefore);
    expect(await warrantyCount()).toBe(warrantiesBefore);
    expect(await logCount(uid, 'VALIDATION_ERROR')).toBe(logsBefore + 1);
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

  describe('statutory warranty is always created', () => {
    it('without commercial fields: only statutory, 24 months, expiry = purchase_date + 24 months', async () => {
      const res = await expectValid(userA, base(userA));
      expect(res.warranties).toHaveLength(1);
      expect(byType(res.warranties, 'statutory')).toMatchObject({
        type: 'statutory',
        period_months: 24,
        expiry_date: '2028-01-15',
      });

      const stored = await warrantyRows(res.product_id);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        product_id: res.product_id,
        type: 'statutory',
        period_months: 24,
        expiry_date: '2028-01-15',
        terms: null,
      });
    });

    it('null commercial fields are treated as absent', async () => {
      const res = await expectValid(userA, base(userA, { commercial_period_months: null, commercial_terms: null }));
      expect(res.warranties).toHaveLength(1);
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2028-01-15' });
      expect(await warrantyRows(res.product_id)).toHaveLength(1);
    });

    it('leap day purchase: statutory expiry clamps to 28 February', async () => {
      const res = await expectValid(userA, base(userA, { purchase_date: '2024-02-29' }));
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2026-02-28' });
      const stored = await warrantyRows(res.product_id);
      expect(stored.find((w) => w.type === 'statutory')).toMatchObject({ expiry_date: '2026-02-28' });
    });

    it('purchase today + 1 day', async () => {
      const res = await expectValid(userA, base(userA, { purchase_date: '2026-06-16' }));
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2028-06-16' });
    });

    it('oldest allowed purchase date (240 months back) gives an already expired statutory record', async () => {
      const res = await expectValid(userA, base(userA, { purchase_date: '2006-06-15' }));
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2008-06-15' });
    });
  });

  describe('commercial warranty when a period is given', () => {
    it('creates commercial and statutory with terms stored', async () => {
      const res = await expectValid(
        userA,
        base(userA, { commercial_period_months: 36, commercial_terms: 'Door-to-door service' }),
      );
      expect(res.warranties).toHaveLength(2);
      expect(byType(res.warranties, 'commercial')).toMatchObject({
        type: 'commercial',
        period_months: 36,
        expiry_date: '2029-01-15',
      });
      expect(byType(res.warranties, 'statutory')).toMatchObject({
        type: 'statutory',
        period_months: 24,
        expiry_date: '2028-01-15',
      });

      const stored = await warrantyRows(res.product_id);
      expect(stored).toHaveLength(2);
      expect(stored.find((w) => w.type === 'commercial')).toMatchObject({
        period_months: 36,
        expiry_date: '2029-01-15',
        terms: 'Door-to-door service',
      });
      expect(stored.find((w) => w.type === 'statutory')).toMatchObject({
        period_months: 24,
        expiry_date: '2028-01-15',
        terms: null,
      });
    });

    it('commercial without terms stores null terms', async () => {
      const res = await expectValid(userA, base(userA, { commercial_period_months: 12 }));
      const stored = await warrantyRows(res.product_id);
      expect(stored.find((w) => w.type === 'commercial')).toMatchObject({
        period_months: 12,
        expiry_date: '2027-01-15',
        terms: null,
      });
    });

    it('lower bound: 1 month, with month-end clamping', async () => {
      const res = await expectValid(userA, base(userA, { purchase_date: '2026-01-31', commercial_period_months: 1 }));
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 1, expiry_date: '2026-02-28' });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2028-01-31' });
    });

    it('upper bound: 120 months', async () => {
      const res = await expectValid(userA, base(userA, { purchase_date: '2026-06-15', commercial_period_months: 120 }));
      expect(byType(res.warranties, 'commercial')).toMatchObject({ period_months: 120, expiry_date: '2036-06-15' });
    });

    it('leap day purchase: 48 months lands on a leap day, 12 months clamps', async () => {
      const a = await expectValid(userA, base(userA, { purchase_date: '2024-02-29', commercial_period_months: 48 }));
      expect(byType(a.warranties, 'commercial')).toMatchObject({ expiry_date: '2028-02-29' });
      const b = await expectValid(userA, base(userA, { purchase_date: '2024-02-29', commercial_period_months: 12 }));
      expect(byType(b.warranties, 'commercial')).toMatchObject({ expiry_date: '2025-02-28' });
    });

    it('accepts 2000-character terms', async () => {
      const terms = 't'.repeat(2000);
      const res = await expectValid(userA, base(userA, { commercial_period_months: 6, commercial_terms: terms }));
      const stored = await warrantyRows(res.product_id);
      expect(stored.find((w) => w.type === 'commercial')?.terms).toBe(terms);
    });

    it('records belong to the returned product only', async () => {
      const res = await expectValid(userA, base(userA, { commercial_period_months: 24 }));
      const stored = await warrantyRows(res.product_id);
      expect(stored.map((w) => w.type).sort()).toEqual(['commercial', 'statutory']);
      expect(stored.every((w) => w.product_id === res.product_id)).toBe(true);
    });
  });

  describe('validation of commercial fields', () => {
    const badPeriods: unknown[] = [0, 121, -1, 1.5, 'abc', true, {}];
    for (const value of badPeriods) {
      it(`rejects commercial_period_months ${JSON.stringify(value)}`, async () => {
        await expectInvalid(userA, base(userA, { commercial_period_months: value }), 'commercial_period_months');
      });
    }

    it('rejects commercial_terms without a period', async () => {
      const res = await expectInvalid(userA, base(userA, { commercial_terms: 'Some terms' }), 'commercial_terms');
      expect(fieldNames(res)).not.toContain('brand');
    });

    it('rejects commercial_terms with a null period', async () => {
      await expectInvalid(
        userA,
        base(userA, { commercial_period_months: null, commercial_terms: 'Some terms' }),
        'commercial_terms',
      );
    });

    it('rejects commercial_terms longer than 2000 characters', async () => {
      await expectInvalid(
        userA,
        base(userA, { commercial_period_months: 12, commercial_terms: 'x'.repeat(2001) }),
        'commercial_terms',
      );
    });

    it('reports commercial errors together with other invalid fields', async () => {
      const res = await expectInvalid(userA, base(userA, { brand: '', commercial_period_months: 0 }), 'brand');
      expect(fieldNames(res)).toEqual(expect.arrayContaining(['brand', 'commercial_period_months']));
    });
  });

  describe('single transaction', () => {
    it('a database failure while inserting warranties rolls back the product and logs TRANSACTION_FAILED', async () => {
      await db.query(`
        CREATE OR REPLACE FUNCTION public.e2_02_fail_warranty() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'simulated warranty failure'; END $$;
      `);
      await db.query(`
        CREATE TRIGGER e2_02_fail_warranty BEFORE INSERT ON public.warranty_records
        FOR EACH ROW EXECUTE FUNCTION public.e2_02_fail_warranty();
      `);
      try {
        const productsBefore = await productCount();
        const warrantiesBefore = await warrantyCount();
        const logsBefore = await logCount(userB, 'TRANSACTION_FAILED');
        const res = await reg(userB, base(userB, { brand: 'Rollback', commercial_period_months: 12 }));
        expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
        expect(await productCount()).toBe(productsBefore);
        expect(await warrantyCount()).toBe(warrantiesBefore);
        expect(
          await count(`SELECT count(*)::int AS n FROM public.products WHERE brand = 'Rollback'`),
        ).toBe(0);
        expect(await logCount(userB, 'TRANSACTION_FAILED')).toBe(logsBefore + 1);
      } finally {
        await db.query(`DROP TRIGGER IF EXISTS e2_02_fail_warranty ON public.warranty_records`);
        await db.query(`DROP FUNCTION IF EXISTS public.e2_02_fail_warranty()`);
      }
      const after = await expectValid(userB, base(userB, { brand: 'AfterRollback' }));
      expect(await warrantyRows(after.product_id)).toHaveLength(1);
    });
  });

  describe('user isolation', () => {
    it("the caller sees own warranty records but not another user's", async () => {
      const res = await expectValid(userA, base(userA, { commercial_period_months: 12 }));

      const seenByA = rows(
        await db.asUser(userA).query(`SELECT warranty_id FROM public.warranty_records WHERE product_id = $1`, [
          res.product_id,
        ]),
      );
      expect(seenByA).toHaveLength(2);

      const seenByB = rows(
        await db.asUser(userB).query(`SELECT warranty_id FROM public.warranty_records WHERE product_id = $1`, [
          res.product_id,
        ]),
      );
      expect(seenByB).toHaveLength(0);
    });
  });
});
