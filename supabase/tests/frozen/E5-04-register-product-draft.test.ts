import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Field = { field: string; message?: string };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E5-04 register_product with draft_id', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let seq = 0;

  const createDraft = async (uid: string, data: Record<string, unknown> = {}) => {
    seq += 1;
    const path = `${uid}/draft-${seq}.jpg`;
    const res = await db
      .asUser(uid)
      .rpc('create_ocr_draft', { p_raw_image_path: path, p_extracted_data: data });
    expect(res).toMatchObject({ ok: true, draft_id: expect.any(Number) });
    return { id: res.draft_id as number, path };
  };

  const fields = (over: Record<string, unknown> = {}) => ({
    brand: 'Bosch',
    model: 'Serie 6',
    purchase_date: '2026-03-01',
    ...over,
  });

  const reg = (uid: string, p: Record<string, unknown>, now: string = NOW) =>
    db.asUser(uid).rpc('register_product', { p, p_now: now });

  const draftRow = async (id: number) =>
    rows<{ status: string; product_id: number | null; raw_image_path: string; user_id: string }>(
      await db.query(
        `SELECT status::text AS status, product_id::int AS product_id, raw_image_path::text AS raw_image_path,
                user_id::text AS user_id
         FROM public.ocr_drafts WHERE draft_id = $1`,
        [id],
      ),
    )[0];

  const productRow = async (id: number) =>
    rows<Record<string, any>>(
      await db.query(
        `SELECT product_id::int AS product_id, user_id::text AS user_id, brand, model, serial_number, store_name,
                to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date, receipt_path
         FROM public.products WHERE product_id = $1`,
        [id],
      ),
    )[0];

  const warrantyRows = async (productId: number) =>
    rows<{ type: string; period_months: number; expiry_date: string; terms: string | null }>(
      await db.query(
        `SELECT type::text AS type, period_months::int AS period_months,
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
    count(
      `SELECT count(*)::int AS n FROM public.error_logs
       WHERE user_id = $1::uuid AND flow = 'FLOW_1' AND error_code = $2`,
      [uid, code],
    );

  const fieldNames = (res: any): string[] => ((res?.fields ?? []) as Field[]).map((f) => f.field);

  const expectDraftNotFound = async (uid: string, p: Record<string, unknown>) => {
    const products = await productCount();
    const warranties = await warrantyCount();
    const logs = await logCount(uid, 'DRAFT_NOT_FOUND');
    const res = await reg(uid, p);
    expect(res).toMatchObject({ ok: false, code: 'DRAFT_NOT_FOUND' });
    expect(await productCount()).toBe(products);
    expect(await warrantyCount()).toBe(warranties);
    expect(await logCount(uid, 'DRAFT_NOT_FOUND')).toBe(logs + 1);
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

  describe('happy path', () => {
    it('creates the product with receipt_path = raw_image_path of the draft and confirms the draft', async () => {
      const draft = await createDraft(userA, { brand: 'Bosch', model: 'Serie 6' });
      const res = await reg(userA, fields({ draft_id: draft.id, store_name: 'MediaMarkt' }));
      expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
      const productId = res.product_id as number;

      expect(await productRow(productId)).toMatchObject({
        user_id: userA,
        brand: 'Bosch',
        model: 'Serie 6',
        store_name: 'MediaMarkt',
        purchase_date: '2026-03-01',
        receipt_path: draft.path,
      });
      expect(await draftRow(draft.id)).toMatchObject({
        status: 'confirmed',
        product_id: productId,
        raw_image_path: draft.path,
        user_id: userA,
      });
    });

    it('returns warranties and stores statutory and commercial records as without a draft', async () => {
      const draft = await createDraft(userA);
      const res = await reg(
        userA,
        fields({ draft_id: draft.id, purchase_date: '2026-01-31', commercial_period_months: 1, commercial_terms: 'Door to door' }),
      );
      expect(res).toMatchObject({ ok: true });
      const warranties = res.warranties as { type: string }[];
      expect(warranties).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: 'statutory', period_months: 24, expiry_date: '2028-01-31' }),
          expect.objectContaining({ type: 'commercial', period_months: 1, expiry_date: '2026-02-28' }),
        ]),
      );
      const stored = await warrantyRows(res.product_id as number);
      expect(stored.find((w) => w.type === 'statutory')).toMatchObject({ period_months: 24, expiry_date: '2028-01-31' });
      expect(stored.find((w) => w.type === 'commercial')).toMatchObject({
        period_months: 1,
        expiry_date: '2026-02-28',
        terms: 'Door to door',
      });
    });

    it('takes product fields from the arguments, not from extracted_data', async () => {
      const draft = await createDraft(userA, {
        brand: 'OcrBrand',
        model: 'OcrModel',
        purchase_date: '2025-01-01',
        store_name: 'OcrStore',
      });
      const res = await reg(
        userA,
        fields({ draft_id: draft.id, brand: '  Sony ', model: 'WH-1000XM5', purchase_date: '2026-02-10' }),
      );
      expect(res).toMatchObject({ ok: true });
      const row = await productRow(res.product_id as number);
      expect(row).toMatchObject({ brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-02-10' });
      expect(row.store_name).toBeNull();
    });

    it('accepts a leap-day purchase date and today+1 with a draft', async () => {
      const leap = await createDraft(userA);
      const r1 = await reg(userA, fields({ draft_id: leap.id, purchase_date: '2024-02-29' }));
      expect(r1).toMatchObject({ ok: true });
      expect((r1.warranties as { type: string }[]).find((w) => w.type === 'statutory')).toMatchObject({
        expiry_date: '2026-02-28',
      });

      const tomorrow = await createDraft(userA);
      const r2 = await reg(userA, fields({ draft_id: tomorrow.id, purchase_date: '2026-06-16' }));
      expect(r2).toMatchObject({ ok: true });
      expect(await draftRow(tomorrow.id)).toMatchObject({ status: 'confirmed', product_id: r2.product_id });
    });

    it('does not touch other pending drafts of the user', async () => {
      const other = await createDraft(userA);
      const used = await createDraft(userA);
      expect(await reg(userA, fields({ draft_id: used.id }))).toMatchObject({ ok: true });
      expect(await draftRow(other.id)).toMatchObject({ status: 'pending', product_id: null });
    });

    it('the product is readable through get_product with the draft image as receipt_path', async () => {
      const draft = await createDraft(userA);
      const res = await reg(userA, fields({ draft_id: draft.id }));
      expect(res).toMatchObject({ ok: true });
      const got = await db.asUser(userA).rpc('get_product', { p_product_id: res.product_id, p_now: NOW });
      expect(got).toMatchObject({ ok: true, product: expect.objectContaining({ receipt_path: draft.path }) });
    });
  });

  describe('DRAFT_NOT_FOUND (FLOW_1)', () => {
    it('a draft that was already confirmed cannot be used again', async () => {
      const draft = await createDraft(userA);
      const first = await reg(userA, fields({ draft_id: draft.id }));
      expect(first).toMatchObject({ ok: true });
      await expectDraftNotFound(userA, fields({ draft_id: draft.id, brand: 'Again' }));
      expect(await draftRow(draft.id)).toMatchObject({ status: 'confirmed', product_id: first.product_id });
      expect(await count(`SELECT count(*)::int AS n FROM public.products WHERE brand = 'Again'`)).toBe(0);
    });

    it('a discarded draft', async () => {
      const draft = await createDraft(userA);
      expect(await db.asUser(userA).rpc('discard_ocr_draft', { p_draft_id: draft.id })).toMatchObject({ ok: true });
      await expectDraftNotFound(userA, fields({ draft_id: draft.id }));
      expect(await draftRow(draft.id)).toMatchObject({ status: 'discarded', product_id: null });
    });

    it("another user's draft stays pending", async () => {
      const draft = await createDraft(userA);
      await expectDraftNotFound(userB, fields({ draft_id: draft.id }));
      expect(await draftRow(draft.id)).toMatchObject({ status: 'pending', product_id: null, user_id: userA });
      expect(await count(`SELECT count(*)::int AS n FROM public.products WHERE user_id = $1::uuid`, [userB])).toBe(0);
    });

    it('a nonexistent draft', async () => {
      await expectDraftNotFound(userA, fields({ draft_id: 987654321 }));
    });
  });

  describe('validation', () => {
    it('receipt_path together with draft_id gives VALIDATION_ERROR on receipt and leaves the draft pending', async () => {
      const draft = await createDraft(userA);
      const products = await productCount();
      const logs = await logCount(userA, 'VALIDATION_ERROR');
      const res = await reg(userA, fields({ draft_id: draft.id, receipt_path: `${userA}/other.jpg` }));
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toContain('receipt');
      expect(await productCount()).toBe(products);
      expect(await logCount(userA, 'VALIDATION_ERROR')).toBe(logs + 1);
      expect(await draftRow(draft.id)).toMatchObject({ status: 'pending', product_id: null });
    });

    it('draft_id null without receipt_path gives VALIDATION_ERROR on receipt', async () => {
      const products = await productCount();
      const res = await reg(userA, fields({ draft_id: null }));
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toContain('receipt');
      expect(await productCount()).toBe(products);
    });

    it('invalid product fields with a valid draft give VALIDATION_ERROR and leave the draft pending', async () => {
      const draft = await createDraft(userA);
      const products = await productCount();
      const res = await reg(userA, fields({ draft_id: draft.id, brand: '', purchase_date: '2026-06-17' }));
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toEqual(expect.arrayContaining(['brand', 'purchase_date']));
      expect(await productCount()).toBe(products);
      expect(await draftRow(draft.id)).toMatchObject({ status: 'pending', product_id: null });

      expect(await reg(userA, fields({ draft_id: draft.id }))).toMatchObject({ ok: true });
    });

    it('without a session returns UNAUTHENTICATED (or is refused) and the draft stays pending', async () => {
      const draft = await createDraft(userA);
      const products = await productCount();
      let res: unknown;
      try {
        res = await db.asAnon().rpc('register_product', { p: fields({ draft_id: draft.id }), p_now: NOW });
      } catch {
        res = undefined;
      }
      if (res !== undefined) expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(await productCount()).toBe(products);
      expect(await draftRow(draft.id)).toMatchObject({ status: 'pending', product_id: null });
    });
  });

  describe('single transaction', () => {
    it('a failure while inserting warranties rolls back, logs TRANSACTION_FAILED and leaves the draft pending with its image', async () => {
      const draft = await createDraft(userA);
      await db.query(`INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('receipts', $1, $2)`, [
        draft.path,
        userA,
      ]);
      await db.query(`
        CREATE OR REPLACE FUNCTION public.e5_04_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'simulated failure'; END $$;
      `);
      await db.query(`
        CREATE TRIGGER e5_04_fail_warranty BEFORE INSERT ON public.warranty_records
        FOR EACH ROW EXECUTE FUNCTION public.e5_04_fail();
      `);
      try {
        const products = await productCount();
        const warranties = await warrantyCount();
        const logs = await logCount(userA, 'TRANSACTION_FAILED');
        const res = await reg(userA, fields({ draft_id: draft.id, brand: 'RollbackDraft' }));
        expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
        expect(await productCount()).toBe(products);
        expect(await warrantyCount()).toBe(warranties);
        expect(await logCount(userA, 'TRANSACTION_FAILED')).toBe(logs + 1);
      } finally {
        await db.query(`DROP TRIGGER IF EXISTS e5_04_fail_warranty ON public.warranty_records`);
      }
      expect(await draftRow(draft.id)).toMatchObject({ status: 'pending', product_id: null, raw_image_path: draft.path });
      expect(
        await count(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'receipts' AND name = $1`, [
          draft.path,
        ]),
      ).toBe(1);

      const retry = await reg(userA, fields({ draft_id: draft.id }));
      expect(retry).toMatchObject({ ok: true });
      expect(await draftRow(draft.id)).toMatchObject({ status: 'confirmed', product_id: retry.product_id });
    });

    it('a failure while confirming the draft rolls back the product', async () => {
      const draft = await createDraft(userA);
      await db.query(`
        CREATE OR REPLACE FUNCTION public.e5_04_fail() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'simulated failure'; END $$;
      `);
      await db.query(`
        CREATE TRIGGER e5_04_fail_draft BEFORE UPDATE ON public.ocr_drafts
        FOR EACH ROW EXECUTE FUNCTION public.e5_04_fail();
      `);
      try {
        const products = await productCount();
        const warranties = await warrantyCount();
        const logs = await logCount(userA, 'TRANSACTION_FAILED');
        const res = await reg(userA, fields({ draft_id: draft.id, brand: 'RollbackConfirm' }));
        expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
        expect(await productCount()).toBe(products);
        expect(await warrantyCount()).toBe(warranties);
        expect(await logCount(userA, 'TRANSACTION_FAILED')).toBe(logs + 1);
      } finally {
        await db.query(`DROP TRIGGER IF EXISTS e5_04_fail_draft ON public.ocr_drafts`);
        await db.query(`DROP FUNCTION IF EXISTS public.e5_04_fail()`);
      }
      expect(await draftRow(draft.id)).toMatchObject({ status: 'pending', product_id: null });
    });
  });

  describe('regular receipt_path still works', () => {
    it('registers with receipt_path only and creates no draft', async () => {
      const drafts = await count(`SELECT count(*)::int AS n FROM public.ocr_drafts`);
      const res = await reg(userA, fields({ receipt_path: `${userA}/plain.jpg` }));
      expect(res).toMatchObject({ ok: true });
      expect(await productRow(res.product_id as number)).toMatchObject({ receipt_path: `${userA}/plain.jpg` });
      expect(await count(`SELECT count(*)::int AS n FROM public.ocr_drafts`)).toBe(drafts);
    });
  });

  describe('delete_product with a draft', () => {
    it('deletes the confirmed draft by cascade and returns the receipt_path once', async () => {
      const draft = await createDraft(userA);
      const res = await reg(userA, fields({ draft_id: draft.id }));
      expect(res).toMatchObject({ ok: true });
      const productId = res.product_id as number;

      const del = await db.asUser(userA).rpc('delete_product', { p_product_id: productId });
      expect(del).toMatchObject({ ok: true, receipt_path: draft.path });
      expect(typeof del.receipt_path).toBe('string');
      expect(await count(`SELECT count(*)::int AS n FROM public.products WHERE product_id = $1`, [productId])).toBe(0);
      expect(await count(`SELECT count(*)::int AS n FROM public.ocr_drafts WHERE draft_id = $1`, [draft.id])).toBe(0);
    });

    it("another user cannot delete the product; the confirmed draft stays", async () => {
      const draft = await createDraft(userA);
      const res = await reg(userA, fields({ draft_id: draft.id }));
      expect(res).toMatchObject({ ok: true });
      const del = await db.asUser(userB).rpc('delete_product', { p_product_id: res.product_id });
      expect(del).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(await draftRow(draft.id)).toMatchObject({ status: 'confirmed', product_id: res.product_id });
    });

    it('deleting a product does not remove unrelated pending drafts', async () => {
      const pending = await createDraft(userA);
      const used = await createDraft(userA);
      const res = await reg(userA, fields({ draft_id: used.id }));
      expect(res).toMatchObject({ ok: true });
      expect(await db.asUser(userA).rpc('delete_product', { p_product_id: res.product_id })).toMatchObject({
        ok: true,
      });
      expect(await draftRow(pending.id)).toMatchObject({ status: 'pending', product_id: null });
    });
  });
});
