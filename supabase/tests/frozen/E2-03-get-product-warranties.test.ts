import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type WarrantyStatus = {
  type: string;
  period_months: number;
  expiry_date: string;
  remaining_days: number;
  state: string;
  terms: string | null;
};
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E2-03 get_product with warranty statuses', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let withCommercial: number;
  let statutoryOnly: number;
  let leapDay: number;
  let monthEnd: number;
  let tomorrow: number;

  const register = async (uid: string, over: Record<string, unknown>) => {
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

  const get = (uid: string, id: number, now: string = NOW) =>
    db.asUser(uid).rpc('get_product', { p_product_id: id, p_now: now });

  const warranties = async (uid: string, id: number, now: string = NOW): Promise<WarrantyStatus[]> => {
    const res = await get(uid, id, now);
    expect(res).toMatchObject({ ok: true, product: { product_id: id } });
    expect(Array.isArray(res.product.warranties)).toBe(true);
    return res.product.warranties as WarrantyStatus[];
  };

  const byType = (ws: WarrantyStatus[], type: string) => ws.find((w) => w.type === type);

  const logCount = async (uid: string, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs WHERE flow = 'FLOW_3' AND error_code = $1 AND user_id = $2`,
        [code, uid],
      ),
    )[0].n;

  const totalLogCount = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    withCommercial = await register(userA, {
      purchase_date: '2026-01-15',
      commercial_period_months: 12,
      commercial_terms: 'Carry-in service',
      receipt_path: `${userA}/r1.jpg`,
    });
    statutoryOnly = await register(userA, { purchase_date: '2026-01-15', receipt_path: `${userA}/r2.jpg` });
    leapDay = await register(userA, {
      purchase_date: '2024-02-29',
      commercial_period_months: 48,
      receipt_path: `${userA}/r3.jpg`,
    });
    monthEnd = await register(userA, {
      purchase_date: '2026-01-31',
      commercial_period_months: 1,
      receipt_path: `${userA}/r4.jpg`,
    });
    tomorrow = await register(userA, { purchase_date: '2026-06-16', receipt_path: `${userA}/r5.jpg` });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('returns warranties sorted by type with full status fields', async () => {
    const ws = await warranties(userA, withCommercial);
    expect(ws.map((w) => w.type)).toEqual(['commercial', 'statutory']);
    expect(ws[0]).toMatchObject({
      type: 'commercial',
      period_months: 12,
      expiry_date: '2027-01-15',
      remaining_days: 214,
      state: 'active',
      terms: 'Carry-in service',
    });
    expect(ws[1]).toMatchObject({
      type: 'statutory',
      period_months: 24,
      expiry_date: '2028-01-15',
      remaining_days: 579,
      state: 'active',
    });
    expect(ws[1]).toHaveProperty('terms', null);
  });

  it('keeps the product fields next to the warranties', async () => {
    const res = await get(userA, withCommercial);
    expect(res).toMatchObject({
      ok: true,
      product: { product_id: withCommercial, brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2026-01-15' },
    });
  });

  it('returns remaining_days as a number and expiry_date as YYYY-MM-DD', async () => {
    const ws = await warranties(userA, withCommercial);
    for (const w of ws) {
      expect(typeof w.remaining_days).toBe('number');
      expect(typeof w.period_months).toBe('number');
      expect(w.expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('product without commercial warranty has only the statutory record', async () => {
    const ws = await warranties(userA, statutoryOnly);
    expect(ws.map((w) => w.type)).toEqual(['statutory']);
    expect(ws[0]).toMatchObject({ period_months: 24, expiry_date: '2028-01-15', remaining_days: 579, state: 'active' });
  });

  it('commercial without terms returns terms null', async () => {
    const ws = await warranties(userA, leapDay);
    expect(byType(ws, 'commercial')).toHaveProperty('terms', null);
  });

  it('on the expiry day the warranty is still active with 0 remaining days', async () => {
    for (const now of ['2027-01-15T00:00:00Z', '2027-01-15T23:59:59Z']) {
      const ws = await warranties(userA, withCommercial, now);
      expect(byType(ws, 'commercial')).toMatchObject({ remaining_days: 0, state: 'active' });
      expect(byType(ws, 'statutory')).toMatchObject({ remaining_days: 365, state: 'active' });
    }
  });

  it('the day after expiry the warranty is expired with negative remaining days', async () => {
    const ws = await warranties(userA, withCommercial, '2027-01-16T00:00:00Z');
    expect(byType(ws, 'commercial')).toMatchObject({ expiry_date: '2027-01-15', remaining_days: -1, state: 'expired' });
    expect(byType(ws, 'statutory')).toMatchObject({ remaining_days: 364, state: 'active' });
  });

  it('one day before expiry gives 1 remaining day', async () => {
    const ws = await warranties(userA, withCommercial, '2027-01-14T12:00:00Z');
    expect(byType(ws, 'commercial')).toMatchObject({ remaining_days: 1, state: 'active' });
  });

  it('both warranties expired', async () => {
    const ws = await warranties(userA, withCommercial, '2028-01-20T08:00:00Z');
    expect(byType(ws, 'commercial')).toMatchObject({ state: 'expired', remaining_days: -370 });
    expect(byType(ws, 'statutory')).toMatchObject({ state: 'expired', remaining_days: -5 });
  });

  it('uses the UTC date of p_now', async () => {
    const utcJan15 = await warranties(userA, withCommercial, '2027-01-16T00:30:00+02:00');
    expect(byType(utcJan15, 'commercial')).toMatchObject({ remaining_days: 0, state: 'active' });
    const utcJan16 = await warranties(userA, withCommercial, '2027-01-15T23:30:00-02:00');
    expect(byType(utcJan16, 'commercial')).toMatchObject({ remaining_days: -1, state: 'expired' });
  });

  it('leap day purchase: statutory clamped to Feb 28 and expired, commercial to Feb 29 of a leap year', async () => {
    const ws = await warranties(userA, leapDay);
    expect(ws.map((w) => w.type)).toEqual(['commercial', 'statutory']);
    expect(byType(ws, 'statutory')).toMatchObject({
      period_months: 24,
      expiry_date: '2026-02-28',
      remaining_days: -107,
      state: 'expired',
    });
    expect(byType(ws, 'commercial')).toMatchObject({
      period_months: 48,
      expiry_date: '2028-02-29',
      remaining_days: 624,
      state: 'active',
    });
  });

  it('month-end purchase: commercial clamped to Feb 28 is expired, statutory active', async () => {
    const ws = await warranties(userA, monthEnd);
    expect(byType(ws, 'commercial')).toMatchObject({
      period_months: 1,
      expiry_date: '2026-02-28',
      remaining_days: -107,
      state: 'expired',
    });
    expect(byType(ws, 'statutory')).toMatchObject({ expiry_date: '2028-01-31', remaining_days: 595, state: 'active' });
  });

  it('purchase dated tomorrow gives statutory remaining days over two years', async () => {
    const ws = await warranties(userA, tomorrow);
    expect(byType(ws, 'statutory')).toMatchObject({ expiry_date: '2028-06-16', remaining_days: 732, state: 'active' });
  });

  it('reading does not write warranty records or logs', async () => {
    const snapshot = async () =>
      rows<{ s: string }>(
        await db.query(
          `SELECT coalesce(string_agg(warranty_id::text || ':' || type || ':' || period_months || ':' || expiry_date::text, ',' ORDER BY warranty_id), '') AS s
           FROM public.warranty_records`,
        ),
      )[0].s;
    const before = await snapshot();
    const logsBefore = await totalLogCount();
    await get(userA, withCommercial, '2030-01-01T00:00:00Z');
    await get(userA, leapDay);
    expect(await snapshot()).toBe(before);
    expect(await totalLogCount()).toBe(logsBefore);
  });

  it("another user's product gives PRODUCT_NOT_FOUND without warranties", async () => {
    const before = await logCount(userB, 'PRODUCT_NOT_FOUND');
    const res = await get(userB, withCommercial);
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    expect(res.product).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain('Carry-in service');
    expect(await logCount(userB, 'PRODUCT_NOT_FOUND')).toBe(before + 1);
  });

  it("RLS hides another user's warranty records", async () => {
    const res = await db
      .asUser(userB)
      .query(`SELECT count(*)::int AS n FROM public.warranty_records WHERE product_id = $1`, [withCommercial]);
    expect(rows<{ n: number }>(res)[0].n).toBe(0);
  });

  describe('product without warranty records', () => {
    let broken: number;
    let commercialOnly: number;

    beforeAll(async () => {
      broken = await register(userA, { purchase_date: '2026-03-01', receipt_path: `${userA}/broken.jpg` });
      commercialOnly = await register(userA, {
        purchase_date: '2026-03-01',
        commercial_period_months: 6,
        receipt_path: `${userA}/commercial-only.jpg`,
      });
      await db.query(`DELETE FROM public.warranty_records WHERE product_id = $1`, [broken]);
      await db.query(`DELETE FROM public.warranty_records WHERE product_id = $1 AND type = 'statutory'`, [commercialOnly]);
    });

    it('gives WARRANTY_NOT_FOUND logged as FLOW_3', async () => {
      const before = await logCount(userA, 'WARRANTY_NOT_FOUND');
      const res = await get(userA, broken);
      expect(res).toMatchObject({ ok: false, code: 'WARRANTY_NOT_FOUND' });
      expect(res.product).toBeUndefined();
      expect(await logCount(userA, 'WARRANTY_NOT_FOUND')).toBe(before + 1);
    });

    it('does not delete or change the product', async () => {
      await get(userA, broken);
      const res = rows<{ n: number }>(
        await db.query(`SELECT count(*)::int AS n FROM public.products WHERE product_id = $1`, [broken]),
      );
      expect(res[0].n).toBe(1);
    });

    it('another user still gets PRODUCT_NOT_FOUND, not WARRANTY_NOT_FOUND', async () => {
      const res = await get(userB, broken);
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });

    it('a product with at least one warranty record is returned normally', async () => {
      const ws = await warranties(userA, commercialOnly);
      expect(ws.map((w) => w.type)).toEqual(['commercial']);
      expect(ws[0]).toMatchObject({ period_months: 6, expiry_date: '2026-09-01', remaining_days: 78, state: 'active' });
    });
  });
});
