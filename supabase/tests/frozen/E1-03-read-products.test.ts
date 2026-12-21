import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';
const ISO_UTC_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

describe('E1-03 list_products and get_product', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let userEmpty: string;
  let a1: number;
  let a2: number;
  let b1: number;

  const register = async (uid: string, over: Record<string, unknown> = {}) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: {
        brand: 'Sony',
        model: 'WH-1000XM5',
        purchase_date: '2026-01-15',
        receipt_path: `${uid}/receipt.jpg`,
        ...over,
      },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true });
    return res.product_id as number;
  };

  const getProduct = (uid: string, id: number) =>
    db.asUser(uid).rpc('get_product', { p_product_id: id, p_now: NOW });

  const listProducts = (uid: string, args: Record<string, unknown> = {}) =>
    db.asUser(uid).rpc('list_products', { ...args, p_now: NOW });

  const logCount = async (code: string, uid: string | null, flow = 'FLOW_3') =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE flow = $1 AND error_code = $2 AND user_id IS NOT DISTINCT FROM $3::uuid`,
        [flow, code, uid],
      ),
    )[0].n;

  const totalLogCount = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  const ids = (res: any): number[] => ((res?.items ?? []) as Array<{ product_id: number }>).map((i) => i.product_id);

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    userEmpty = await db.createUser('empty@example.com');
    a1 = await register(userA, {
      brand: 'Sony',
      model: 'WH-1000XM5',
      serial_number: 'SN-123',
      store_name: 'Media Markt',
      purchase_date: '2026-01-15',
      receipt_path: `${userA}/r1.jpg`,
    });
    a2 = await register(userA, {
      brand: 'Bosch',
      model: 'Serie 6',
      purchase_date: '2024-02-29',
      receipt_path: `${userA}/r2.jpg`,
    });
    b1 = await register(userB, {
      brand: 'Apple',
      model: 'iPhone 17',
      purchase_date: '2026-06-15',
      receipt_path: `${userB}/r1.jpg`,
    });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  describe('get_product', () => {
    it('returns the own product with all product fields', async () => {
      const res = await getProduct(userA, a1);
      expect(res).toMatchObject({
        ok: true,
        product: {
          product_id: a1,
          brand: 'Sony',
          model: 'WH-1000XM5',
          serial_number: 'SN-123',
          store_name: 'Media Markt',
          purchase_date: '2026-01-15',
          receipt_path: `${userA}/r1.jpg`,
        },
      });
      expect(typeof res.product.product_id).toBe('number');
    });

    it('returns purchase_date as YYYY-MM-DD (leap day preserved)', async () => {
      const res = await getProduct(userA, a2);
      expect(res).toMatchObject({ ok: true, product: { product_id: a2, purchase_date: '2024-02-29' } });
    });

    it('returns null for absent optional fields', async () => {
      const res = await getProduct(userA, a2);
      expect(res.ok).toBe(true);
      expect(res.product.serial_number).toBeNull();
      expect(res.product.store_name).toBeNull();
    });

    it('returns created_at as ISO 8601 UTC with Z matching the stored timestamp', async () => {
      const res = await getProduct(userA, a1);
      expect(res.ok).toBe(true);
      expect(typeof res.product.created_at).toBe('string');
      expect(res.product.created_at).toMatch(ISO_UTC_Z);
      const stored = rows<{ ms: number }>(
        await db.query(
          `SELECT (extract(epoch FROM created_at) * 1000)::float8 AS ms FROM public.products WHERE product_id = $1`,
          [a1],
        ),
      )[0].ms;
      expect(Math.abs(Date.parse(res.product.created_at) - Number(stored))).toBeLessThan(1000);
    });

    it('returns a product registered with today as purchase date', async () => {
      const res = await getProduct(userB, b1);
      expect(res).toMatchObject({ ok: true, product: { product_id: b1, purchase_date: '2026-06-15' } });
    });

    it("another user's product gives PRODUCT_NOT_FOUND logged as FLOW_3", async () => {
      const before = await logCount('PRODUCT_NOT_FOUND', userB);
      const res = await getProduct(userB, a1);
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(res.product).toBeUndefined();
      expect(await logCount('PRODUCT_NOT_FOUND', userB)).toBe(before + 1);
    });

    it('nonexistent product gives PRODUCT_NOT_FOUND logged as FLOW_3', async () => {
      const before = await logCount('PRODUCT_NOT_FOUND', userA);
      const res = await getProduct(userA, 987654321);
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(await logCount('PRODUCT_NOT_FOUND', userA)).toBe(before + 1);
    });

    it('does not modify the product of another user', async () => {
      await getProduct(userB, a1);
      const res = await getProduct(userA, a1);
      expect(res).toMatchObject({ ok: true, product: { product_id: a1, brand: 'Sony' } });
    });

    it('without a session gives UNAUTHENTICATED and is not logged', async () => {
      const before = await totalLogCount();
      const res = await db.asAnon().rpc('get_product', { p_product_id: a1, p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(res.product).toBeUndefined();
      expect(await totalLogCount()).toBe(before);
    });
  });

  describe('list_products', () => {
    it('returns only own products with list fields', async () => {
      const res = await listProducts(userA);
      expect(res).toMatchObject({ ok: true });
      expect(Array.isArray(res.items)).toBe(true);
      expect(ids(res).sort((x, y) => x - y)).toEqual([a1, a2].sort((x, y) => x - y));
      expect(res.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ product_id: a1, brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-01-15' }),
          expect.objectContaining({ product_id: a2, brand: 'Bosch', model: 'Serie 6', purchase_date: '2024-02-29' }),
        ]),
      );
    });

    it("does not include another user's products", async () => {
      const resB = await listProducts(userB);
      expect(resB).toMatchObject({ ok: true });
      expect(ids(resB)).toEqual([b1]);
      expect(resB.items[0]).toMatchObject({ product_id: b1, brand: 'Apple', model: 'iPhone 17', purchase_date: '2026-06-15' });
      expect(ids(await listProducts(userA))).not.toContain(b1);
    });

    it('returns an empty list for a user without products', async () => {
      const res = await listProducts(userEmpty);
      expect(res).toMatchObject({ ok: true });
      expect(res.items).toEqual([]);
    });

    it('accepts the default parameters explicitly', async () => {
      const res = await listProducts(userA, { p_state: 'all', p_q: null, p_sort: 'nearest_expiry' });
      expect(res).toMatchObject({ ok: true });
      expect(ids(res).sort((x, y) => x - y)).toEqual([a1, a2].sort((x, y) => x - y));
    });

    it('works without p_now (default)', async () => {
      const res = await db.asUser(userA).rpc('list_products');
      expect(res).toMatchObject({ ok: true });
      expect(ids(res)).toEqual(expect.arrayContaining([a1, a2]));
    });

    it('returns product_id as a number', async () => {
      const res = await listProducts(userA);
      for (const item of res.items) expect(typeof item.product_id).toBe('number');
    });

    it('does not log anything on success', async () => {
      const before = await totalLogCount();
      await listProducts(userA);
      await getProduct(userA, a1);
      expect(await totalLogCount()).toBe(before);
    });

    it('without a session gives UNAUTHENTICATED and is not logged', async () => {
      const before = await totalLogCount();
      const res = await db.asAnon().rpc('list_products', { p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(res.items).toBeUndefined();
      expect(await totalLogCount()).toBe(before);
    });
  });
});
