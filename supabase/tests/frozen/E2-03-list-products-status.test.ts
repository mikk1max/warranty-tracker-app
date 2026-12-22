import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Item = {
  product_id: number;
  brand: string;
  model: string;
  purchase_date: string;
  nearest_expiry_date: string;
  days_remaining: number;
  badge: string;
};
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E2-03 list_products with nearest expiry, days remaining and badge', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let userBroken: string;
  const p: Record<string, number> = {};
  let bProduct: number;

  const register = async (uid: string, over: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-01-15', receipt_path: `${uid}/receipt.jpg`, ...over },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true });
    return res.product_id as number;
  };

  const list = async (uid: string, now: string = NOW): Promise<Item[]> => {
    const res = await db.asUser(uid).rpc('list_products', { p_now: now });
    expect(res).toMatchObject({ ok: true });
    expect(Array.isArray(res.items)).toBe(true);
    return res.items as Item[];
  };

  const item = async (uid: string, id: number, now: string = NOW) => {
    const found = (await list(uid, now)).find((i) => i.product_id === id);
    expect(found).toBeDefined();
    return found as Item;
  };

  const logCount = async (uid: string, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs WHERE flow = 'FLOW_3' AND error_code = $1 AND user_id = $2`,
        [code, uid],
      ),
    )[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    userBroken = await db.createUser('broken@example.com');
    p.c12 = await register(userA, { purchase_date: '2026-01-15', commercial_period_months: 12 });
    p.c36 = await register(userA, { purchase_date: '2026-01-15', commercial_period_months: 36 });
    p.allExpired = await register(userA, { purchase_date: '2024-02-29', commercial_period_months: 12 });
    p.monthEnd = await register(userA, { purchase_date: '2026-01-31', commercial_period_months: 1 });
    p.today = await register(userA, { purchase_date: '2024-06-15' });
    p.yesterday = await register(userA, { purchase_date: '2024-06-14' });
    p.in30 = await register(userA, { purchase_date: '2024-07-15' });
    p.in31 = await register(userA, { purchase_date: '2024-07-16' });
    p.tomorrowPurchase = await register(userA, { purchase_date: '2026-06-16' });
    bProduct = await register(userB, { brand: 'Apple', model: 'iPhone 17', purchase_date: '2026-06-01' });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('every item has nearest_expiry_date (YYYY-MM-DD), numeric days_remaining and a known badge', async () => {
    const items = await list(userA);
    expect(items.length).toBeGreaterThanOrEqual(Object.keys(p).length);
    for (const i of items) {
      expect(i.nearest_expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof i.days_remaining).toBe('number');
      expect(['active', 'expiring_soon', 'expired']).toContain(i.badge);
    }
  });

  it('keeps the E1 list fields', async () => {
    expect(await item(userA, p.c12)).toMatchObject({
      product_id: p.c12,
      brand: 'Sony',
      model: 'WH-1000XM5',
      purchase_date: '2026-01-15',
    });
  });

  it('nearest expiry is the earliest non-expired warranty (commercial before statutory)', async () => {
    expect(await item(userA, p.c12)).toMatchObject({
      nearest_expiry_date: '2027-01-15',
      days_remaining: 214,
      badge: 'active',
    });
  });

  it('nearest expiry is the earliest non-expired warranty (statutory before commercial)', async () => {
    expect(await item(userA, p.c36)).toMatchObject({
      nearest_expiry_date: '2028-01-15',
      days_remaining: 579,
      badge: 'active',
    });
  });

  it('expired warranties are skipped when another one is still active (month-end clamp)', async () => {
    expect(await item(userA, p.monthEnd)).toMatchObject({
      nearest_expiry_date: '2028-01-31',
      days_remaining: 595,
      badge: 'active',
    });
  });

  it('when all warranties expired, nearest expiry is the latest one (leap day purchase)', async () => {
    expect(await item(userA, p.allExpired)).toMatchObject({
      nearest_expiry_date: '2026-02-28',
      days_remaining: -107,
      badge: 'expired',
    });
  });

  it('expiry today: 0 days remaining, expiring_soon', async () => {
    expect(await item(userA, p.today)).toMatchObject({
      nearest_expiry_date: '2026-06-15',
      days_remaining: 0,
      badge: 'expiring_soon',
    });
  });

  it('expiry yesterday: -1 days remaining, expired', async () => {
    expect(await item(userA, p.yesterday)).toMatchObject({
      nearest_expiry_date: '2026-06-14',
      days_remaining: -1,
      badge: 'expired',
    });
  });

  it('30 days remaining is expiring_soon, 31 is active', async () => {
    expect(await item(userA, p.in30)).toMatchObject({
      nearest_expiry_date: '2026-07-15',
      days_remaining: 30,
      badge: 'expiring_soon',
    });
    expect(await item(userA, p.in31)).toMatchObject({
      nearest_expiry_date: '2026-07-16',
      days_remaining: 31,
      badge: 'active',
    });
  });

  it('purchase dated tomorrow', async () => {
    expect(await item(userA, p.tomorrowPurchase)).toMatchObject({
      nearest_expiry_date: '2028-06-16',
      days_remaining: 732,
      badge: 'active',
    });
  });

  it('status moves with p_now across the badge boundaries', async () => {
    expect(await item(userA, p.c12, '2026-12-15T09:00:00Z')).toMatchObject({
      nearest_expiry_date: '2027-01-15',
      days_remaining: 31,
      badge: 'active',
    });
    expect(await item(userA, p.c12, '2026-12-16T00:00:00Z')).toMatchObject({
      nearest_expiry_date: '2027-01-15',
      days_remaining: 30,
      badge: 'expiring_soon',
    });
    expect(await item(userA, p.c12, '2027-01-15T23:59:59Z')).toMatchObject({
      nearest_expiry_date: '2027-01-15',
      days_remaining: 0,
      badge: 'expiring_soon',
    });
    expect(await item(userA, p.c12, '2027-01-16T00:00:00Z')).toMatchObject({
      nearest_expiry_date: '2028-01-15',
      days_remaining: 364,
      badge: 'active',
    });
    expect(await item(userA, p.c12, '2028-01-16T00:00:00Z')).toMatchObject({
      nearest_expiry_date: '2028-01-15',
      days_remaining: -1,
      badge: 'expired',
    });
  });

  it('uses the UTC date of p_now', async () => {
    expect(await item(userA, p.today, '2026-06-16T01:00:00+02:00')).toMatchObject({
      days_remaining: 0,
      badge: 'expiring_soon',
    });
    expect(await item(userA, p.today, '2026-06-15T23:00:00-02:00')).toMatchObject({
      days_remaining: -1,
      badge: 'expired',
    });
  });

  it('list and details agree on remaining days of the nearest warranty', async () => {
    const res = await db.asUser(userA).rpc('get_product', { p_product_id: p.c12, p_now: NOW });
    expect(res).toMatchObject({ ok: true });
    const commercial = (res.product.warranties as Array<{ type: string; remaining_days: number; expiry_date: string }>).find(
      (w) => w.type === 'commercial',
    );
    const listed = await item(userA, p.c12);
    expect(commercial).toMatchObject({ expiry_date: listed.nearest_expiry_date, remaining_days: listed.days_remaining });
  });

  it("does not include another user's products and computes their status independently", async () => {
    const ids = (await list(userA)).map((i) => i.product_id);
    expect(ids).not.toContain(bProduct);
    const itemsB = await list(userB);
    expect(itemsB.map((i) => i.product_id)).toEqual([bProduct]);
    expect(itemsB[0]).toMatchObject({ nearest_expiry_date: '2028-06-01', days_remaining: 717, badge: 'active' });
  });

  describe('product without warranty records', () => {
    let good: number;
    let broken: number;

    beforeAll(async () => {
      good = await register(userBroken, { purchase_date: '2026-02-01' });
      broken = await register(userBroken, { purchase_date: '2026-03-01' });
      await db.query(`DELETE FROM public.warranty_records WHERE product_id = $1`, [broken]);
    });

    it('list_products gives WARRANTY_NOT_FOUND logged as FLOW_3', async () => {
      const before = await logCount(userBroken, 'WARRANTY_NOT_FOUND');
      const res = await db.asUser(userBroken).rpc('list_products', { p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'WARRANTY_NOT_FOUND' });
      expect(res.items).toBeUndefined();
      expect(await logCount(userBroken, 'WARRANTY_NOT_FOUND')).toBe(before + 1);
    });

    it('get_product of the broken product gives WARRANTY_NOT_FOUND, the healthy one is fine', async () => {
      expect(await db.asUser(userBroken).rpc('get_product', { p_product_id: broken, p_now: NOW })).toMatchObject({
        ok: false,
        code: 'WARRANTY_NOT_FOUND',
      });
      expect(await db.asUser(userBroken).rpc('get_product', { p_product_id: good, p_now: NOW })).toMatchObject({
        ok: true,
        product: { product_id: good },
      });
    });

    it("other users' lists are not affected", async () => {
      const before = await logCount(userA, 'WARRANTY_NOT_FOUND');
      const items = await list(userA);
      expect(items.map((i) => i.product_id)).not.toContain(broken);
      expect(await logCount(userA, 'WARRANTY_NOT_FOUND')).toBe(before);
    });

    it('does not delete products while reading', async () => {
      await db.asUser(userBroken).rpc('list_products', { p_now: NOW });
      const n = rows<{ n: number }>(
        await db.query(`SELECT count(*)::int AS n FROM public.products WHERE product_id = ANY($1::bigint[])`, [[good, broken]]),
      )[0].n;
      expect(n).toBe(2);
    });
  });
});
