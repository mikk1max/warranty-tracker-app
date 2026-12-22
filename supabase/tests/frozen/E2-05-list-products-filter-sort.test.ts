import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Item = { product_id: number; brand: string; model: string; badge: string; nearest_expiry_date: string };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E2-05 list_products filter, search and sort', () => {
  let db: Db;
  let user: string;
  let other: string;
  let otherSony: number;
  const p: Record<string, number> = {};

  const register = async (uid: string, over: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-01-15', receipt_path: `${uid}/receipt.jpg`, ...over },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true });
    return res.product_id as number;
  };

  const list = async (args: Record<string, unknown> = {}, uid: string = user): Promise<number[]> => {
    const res = await db.asUser(uid).rpc('list_products', { ...args, p_now: NOW });
    expect(res).toMatchObject({ ok: true });
    expect(Array.isArray(res.items)).toBe(true);
    return (res.items as Item[]).map((i) => i.product_id);
  };

  const logCount = async (uid: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs WHERE flow = 'FLOW_3' AND error_code = 'VALIDATION_ERROR' AND user_id = $1`,
        [uid],
      ),
    )[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    user = await db.createUser('filter@example.com');
    other = await db.createUser('other@example.com');
    // statutory warranty 24 months; NOW = 2026-06-15
    p.s1 = await register(user, { brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-01-15' }); // 2028-01-15 active
    p.s2 = await register(user, { brand: 'apple', model: 'iPhone 100%', purchase_date: '2024-07-01' }); // 2026-07-01 expiring_soon
    p.s3 = await register(user, { brand: 'Bosch', model: 'Serie_8', purchase_date: '2024-03-10' }); // 2026-03-10 expired
    p.s4 = await register(user, { brand: 'Apple', model: 'AirPods', purchase_date: '2026-03-01' }); // 2028-03-01 active
    p.s5 = await register(user, { brand: 'Samsung', model: 'Galaxy', purchase_date: '2024-06-15' }); // 2026-06-15 expiring_soon (0 days)
    p.s6 = await register(user, { brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-01-15' }); // tie with s1
    p.s7 = await register(user, { brand: 'LG', model: 'OLED100x', purchase_date: '2024-06-14' }); // 2026-06-14 expired
    otherSony = await register(other, { brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-02-01' });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  describe('sorting', () => {
    it('defaults to nearest_expiry ascending with ties by product_id', async () => {
      const expected = [p.s3, p.s7, p.s5, p.s2, p.s1, p.s6, p.s4];
      expect(await list()).toEqual(expected);
      expect(await list({ p_sort: 'nearest_expiry' })).toEqual(expected);
      expect(await list({ p_state: 'all', p_q: null, p_sort: 'nearest_expiry' })).toEqual(expected);
    });

    it('purchase_date sorts newest first with ties by product_id', async () => {
      expect(await list({ p_sort: 'purchase_date' })).toEqual([p.s4, p.s1, p.s6, p.s2, p.s5, p.s7, p.s3]);
    });

    it('brand sorts case-insensitively, then by model, ties by product_id', async () => {
      expect(await list({ p_sort: 'brand' })).toEqual([p.s4, p.s2, p.s3, p.s7, p.s5, p.s1, p.s6]);
    });
  });

  describe('state filter (by badge)', () => {
    it('all returns every product of the user', async () => {
      expect(await list({ p_state: 'all' })).toEqual([p.s3, p.s7, p.s5, p.s2, p.s1, p.s6, p.s4]);
    });

    it('active', async () => {
      expect(await list({ p_state: 'active' })).toEqual([p.s1, p.s6, p.s4]);
    });

    it('expiring_soon includes expiry today (0 days)', async () => {
      expect(await list({ p_state: 'expiring_soon' })).toEqual([p.s5, p.s2]);
    });

    it('expired includes expiry yesterday', async () => {
      expect(await list({ p_state: 'expired' })).toEqual([p.s3, p.s7]);
    });

    it('returned items carry the badge matching the filter', async () => {
      for (const state of ['active', 'expiring_soon', 'expired']) {
        const res = await db.asUser(user).rpc('list_products', { p_state: state, p_now: NOW });
        expect(res).toMatchObject({ ok: true });
        for (const i of res.items as Item[]) expect(i.badge).toBe(state);
      }
    });

    it('filter follows p_now', async () => {
      const res = await db.asUser(user).rpc('list_products', { p_state: 'expired', p_now: '2026-07-02T00:00:00Z' });
      expect(res).toMatchObject({ ok: true });
      expect((res.items as Item[]).map((i) => i.product_id)).toEqual([p.s3, p.s7, p.s5, p.s2]);
    });
  });

  describe('search', () => {
    it('matches brand case-insensitively', async () => {
      expect(await list({ p_q: 'sONy' })).toEqual([p.s1, p.s6]);
    });

    it('matches model substring', async () => {
      expect(await list({ p_q: 'xm5' })).toEqual([p.s1, p.s6]);
      expect(await list({ p_q: 'led1' })).toEqual([p.s7]);
    });

    it('trims the query', async () => {
      expect(await list({ p_q: '  APPLE  ', p_sort: 'brand' })).toEqual([p.s4, p.s2]);
    });

    it('empty or blank query does not filter', async () => {
      const all = [p.s3, p.s7, p.s5, p.s2, p.s1, p.s6, p.s4];
      expect(await list({ p_q: '' })).toEqual(all);
      expect(await list({ p_q: '   ' })).toEqual(all);
    });

    it('treats % literally', async () => {
      expect(await list({ p_q: '100%' })).toEqual([p.s2]);
      expect(await list({ p_q: '%' })).toEqual([p.s2]);
    });

    it('treats _ literally', async () => {
      expect(await list({ p_q: '_' })).toEqual([p.s3]);
      expect(await list({ p_q: 'e_8' })).toEqual([p.s3]);
      expect(await list({ p_q: 'OLED_00' })).toEqual([]);
    });

    it('no match gives an empty list', async () => {
      expect(await list({ p_q: 'Nokia' })).toEqual([]);
    });

    it('accepts a 100-character query', async () => {
      expect(await list({ p_q: 'x'.repeat(100) })).toEqual([]);
    });

    it('combines state, search and sort', async () => {
      expect(await list({ p_state: 'active', p_q: 'apple', p_sort: 'brand' })).toEqual([p.s4]);
      expect(await list({ p_state: 'expiring_soon', p_q: 'a', p_sort: 'brand' })).toEqual([p.s2, p.s5]);
      expect(await list({ p_state: 'active', p_q: 'o', p_sort: 'purchase_date' })).toEqual([p.s4, p.s1, p.s6]);
    });
  });

  describe('isolation', () => {
    it("never returns another user's products, even when they match", async () => {
      const ids = await list({ p_q: 'sony', p_state: 'active', p_sort: 'brand' });
      expect(ids).not.toContain(otherSony);
      expect(await list({ p_q: 'sony' }, other)).toEqual([otherSony]);
      expect(await list({ p_q: 'apple' }, other)).toEqual([]);
    });
  });

  describe('validation', () => {
    const expectInvalid = async (args: Record<string, unknown>, field: string) => {
      const before = await logCount(user);
      const res = await db.asUser(user).rpc('list_products', { ...args, p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(res.items).toBeUndefined();
      expect(res.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field })]));
      expect(await logCount(user)).toBe(before + 1);
    };

    it('unknown state', async () => {
      await expectInvalid({ p_state: 'broken' }, 'state');
      await expectInvalid({ p_state: '' }, 'state');
    });

    it('unknown sort', async () => {
      await expectInvalid({ p_sort: 'price' }, 'sort');
      await expectInvalid({ p_sort: '' }, 'sort');
    });

    it('query longer than 100 characters', async () => {
      await expectInvalid({ p_q: 'x'.repeat(101) }, 'q');
    });

    it('anonymous call is UNAUTHENTICATED', async () => {
      expect(await db.asAnon().rpc('list_products', { p_state: 'all', p_now: NOW })).toMatchObject({
        ok: false,
        code: 'UNAUTHENTICATED',
      });
    });
  });
});
