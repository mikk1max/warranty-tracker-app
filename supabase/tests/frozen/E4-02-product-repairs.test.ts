import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Warranty = { type: string; expiry_date: string };

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';
const PURCHASE = '2026-01-15';

const byType = (ws: Warranty[] | undefined, type: string) => (ws ?? []).find((w) => w.type === type);

describe('E4-02 last_service_date and purchase date vs repairs', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const register = async (uid: string, purchaseDate = PURCHASE, extra: Record<string, unknown> = {}) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: purchaseDate, receipt_path: `${uid}/r.jpg`, ...extra },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const add = async (uid: string, productId: number, repairDate: string) => {
    const res = await db
      .asUser(uid)
      .rpc('add_repair', { p_product_id: productId, p: { repair_date: repairDate }, p_now: NOW });
    expect(res).toMatchObject({ ok: true, repair_id: expect.any(Number) });
    return res.repair_id as number;
  };

  const get = (uid: string, id: number) => db.asUser(uid).rpc('get_product', { p_product_id: id, p_now: NOW });

  const update = (uid: string, id: number, p: Record<string, unknown>) =>
    db.asUser(uid).rpc('update_product', { p_product_id: id, p, p_now: NOW });

  const productRow = async (id: number) =>
    rows<{ brand: string; purchase_date: string }>(
      await db.query(
        `SELECT brand, purchase_date::text AS purchase_date FROM public.products WHERE product_id = $1`,
        [id],
      ),
    )[0];

  const statutoryExpiry = async (id: number) =>
    rows<{ expiry_date: string }>(
      await db.query(
        `SELECT expiry_date::text AS expiry_date FROM public.warranty_records
         WHERE product_id = $1 AND type::text = 'statutory'`,
        [id],
      ),
    )[0]?.expiry_date;

  const logCount = async (uid: string, code: string, flow: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id = $1::uuid AND flow = $2 AND error_code = $3`,
        [uid, flow, code],
      ),
    )[0].n;

  const fieldNames = (res: { fields?: { field: string }[] }) => (res.fields ?? []).map((f) => f.field);

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e4-02-prod-a@example.com');
    userB = await db.createUser('e4-02-prod-b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  describe('get_product last_service_date', () => {
    it('is null for a product without repairs', async () => {
      const p = await register(userA);
      const res = await get(userA, p);
      expect(res).toMatchObject({ ok: true, product: { product_id: p } });
      expect(res.product).toHaveProperty('last_service_date');
      expect(res.product.last_service_date).toBeNull();
    });

    it('equals the only repair date', async () => {
      const p = await register(userA);
      await add(userA, p, '2026-03-10');
      expect(await get(userA, p)).toMatchObject({ ok: true, product: { last_service_date: '2026-03-10' } });
    });

    it('is the latest repair_date regardless of insertion order', async () => {
      const p = await register(userA);
      await add(userA, p, '2026-05-20');
      await add(userA, p, '2026-02-01');
      expect(await get(userA, p)).toMatchObject({ product: { last_service_date: '2026-05-20' } });
      await add(userA, p, '2026-06-16');
      expect(await get(userA, p)).toMatchObject({ product: { last_service_date: '2026-06-16' } });
    });

    it("ignores repairs of other products, including another user's", async () => {
      const p1 = await register(userA);
      const p2 = await register(userA);
      const pb = await register(userB);
      await add(userA, p1, '2026-02-02');
      await add(userA, p2, '2026-05-05');
      await add(userB, pb, '2026-06-01');
      expect(await get(userA, p1)).toMatchObject({ product: { last_service_date: '2026-02-02' } });
    });

    it('still keeps warranties in the product details', async () => {
      const p = await register(userA);
      await add(userA, p, '2026-03-10');
      const res = await get(userA, p);
      expect(byType(res.product.warranties, 'statutory')).toMatchObject({ expiry_date: '2028-01-15' });
    });

    it("returns PRODUCT_NOT_FOUND for another user's product", async () => {
      const pb = await register(userB);
      await add(userB, pb, '2026-03-10');
      expect(await get(userA, pb)).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });
  });

  describe('update_product purchase_date vs earliest repair_date', () => {
    const withRepairs = async (uid = userA) => {
      const p = await register(uid);
      await add(uid, p, '2026-05-01');
      await add(uid, p, '2026-03-10');
      await add(uid, p, '2026-04-01');
      return p;
    };

    it('rejects a purchase_date one day after the earliest repair, changes nothing and logs FLOW_7', async () => {
      const p = await withRepairs();
      const logs = await logCount(userA, 'VALIDATION_ERROR', 'FLOW_7');
      const res = await update(userA, p, { purchase_date: '2026-03-11' });
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toContain('purchase_date');
      expect(await productRow(p)).toMatchObject({ purchase_date: PURCHASE });
      expect(await statutoryExpiry(p)).toBe('2028-01-15');
      expect(await logCount(userA, 'VALIDATION_ERROR', 'FLOW_7')).toBe(logs + 1);
    });

    it('rejects a purchase_date after the earliest repair even when it is before the latest one', async () => {
      const p = await withRepairs();
      const res = await update(userA, p, { purchase_date: '2026-04-15' });
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toContain('purchase_date');
    });

    it('rejects the whole update, so other fields in the request are not saved', async () => {
      const p = await withRepairs();
      const res = await update(userA, p, { brand: 'Siemens', purchase_date: '2026-06-01' });
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toContain('purchase_date');
      expect(await productRow(p)).toMatchObject({ brand: 'Bosch', purchase_date: PURCHASE });
    });

    it('accepts a purchase_date equal to the earliest repair and recalculates warranties', async () => {
      const p = await withRepairs();
      const res = await update(userA, p, { purchase_date: '2026-03-10' });
      expect(res).toMatchObject({ ok: true, product: { product_id: p, purchase_date: '2026-03-10' } });
      expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2028-03-10' });
      expect(await productRow(p)).toMatchObject({ purchase_date: '2026-03-10' });
      expect(await statutoryExpiry(p)).toBe('2028-03-10');
    });

    it('accepts a purchase_date earlier than the earliest repair', async () => {
      const p = await withRepairs();
      const res = await update(userA, p, { purchase_date: '2025-12-31' });
      expect(res).toMatchObject({ ok: true, product: { purchase_date: '2025-12-31' } });
      expect(await statutoryExpiry(p)).toBe('2027-12-31');
    });

    it('updates other fields without purchase_date on a product with repairs', async () => {
      const p = await withRepairs();
      const res = await update(userA, p, { brand: 'Siemens' });
      expect(res).toMatchObject({ ok: true, product: { brand: 'Siemens', purchase_date: PURCHASE } });
    });

    it('allows any valid later purchase_date on a product without repairs', async () => {
      const p = await register(userA);
      const res = await update(userA, p, { purchase_date: '2026-06-16' });
      expect(res).toMatchObject({ ok: true, product: { purchase_date: '2026-06-16' } });
    });

    it('ignores repairs of other products', async () => {
      const p = await register(userA);
      const other = await register(userA);
      await add(userA, other, '2026-02-01');
      const res = await update(userA, p, { purchase_date: '2026-03-01' });
      expect(res).toMatchObject({ ok: true, product: { purchase_date: '2026-03-01' } });
    });

    it('after moving purchase_date to the earliest repair, a repair before it is rejected', async () => {
      const p = await withRepairs();
      expect(await update(userA, p, { purchase_date: '2026-03-10' })).toMatchObject({ ok: true });
      const res = await db
        .asUser(userA)
        .rpc('add_repair', { p_product_id: p, p: { repair_date: '2026-03-09' }, p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toContain('repair_date');
    });

    it('still reports other validation errors (future purchase_date) on a product with repairs', async () => {
      const p = await withRepairs();
      const res = await update(userA, p, { purchase_date: '2026-06-17' });
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(fieldNames(res)).toContain('purchase_date');
      expect(await productRow(p)).toMatchObject({ purchase_date: PURCHASE });
    });

    it("returns PRODUCT_NOT_FOUND, not VALIDATION_ERROR, for another user's product with repairs", async () => {
      const pb = await withRepairs(userB);
      const logs = await logCount(userA, 'PRODUCT_NOT_FOUND', 'FLOW_7');
      const res = await update(userA, pb, { purchase_date: '2026-06-01' });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(res.fields ?? null).toBeNull();
      expect(await productRow(pb)).toMatchObject({ purchase_date: PURCHASE });
      expect(await logCount(userA, 'PRODUCT_NOT_FOUND', 'FLOW_7')).toBe(logs + 1);
    });

    it("another user's valid purchase_date change is still PRODUCT_NOT_FOUND", async () => {
      const pb = await withRepairs(userB);
      const res = await update(userA, pb, { purchase_date: '2026-02-01' });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(await productRow(pb)).toMatchObject({ purchase_date: PURCHASE });
    });
  });
});
