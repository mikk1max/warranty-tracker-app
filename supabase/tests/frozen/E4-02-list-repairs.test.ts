import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Item = {
  repair_id: number;
  repair_date: string;
  description: string | null;
  cost: number | null;
  service_center: string | null;
  created_at: string;
};

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';
const PURCHASE = '2026-01-15';

describe('E4-02 list_repairs', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const register = async (uid: string, purchaseDate = PURCHASE) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: purchaseDate, receipt_path: `${uid}/r.jpg` },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const add = async (uid: string, productId: number, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('add_repair', { p_product_id: productId, p, p_now: NOW });
    expect(res).toMatchObject({ ok: true, repair_id: expect.any(Number) });
    return res.repair_id as number;
  };

  const list = (uid: string, productId: number) => db.asUser(uid).rpc('list_repairs', { p_product_id: productId });

  const logCount = async (uid: string | null, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id IS NOT DISTINCT FROM $1::uuid AND flow = 'FLOW_5' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  const totalLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e4-02-list-a@example.com');
    userB = await db.createUser('e4-02-list-b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('returns an empty list for a product without repairs', async () => {
    const p = await register(userA);
    const res = await list(userA, p);
    expect(res).toMatchObject({ ok: true });
    expect(res.items).toEqual([]);
  });

  it('returns all fields with cost as a JSON number', async () => {
    const p = await register(userA);
    const id = await add(userA, p, {
      repair_date: '2026-03-10',
      description: 'Replaced the drain pump',
      cost: 249.99,
      service_center: 'Bosch Service Warszawa',
    });
    const res = await list(userA, p);
    expect(res).toMatchObject({ ok: true });
    expect(res.items).toHaveLength(1);
    const item = res.items[0] as Item;
    expect(item).toMatchObject({
      repair_id: id,
      repair_date: '2026-03-10',
      description: 'Replaced the drain pump',
      cost: 249.99,
      service_center: 'Bosch Service Warszawa',
    });
    expect(typeof item.cost).toBe('number');
    expect(typeof item.repair_id).toBe('number');
    expect(item.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/);
  });

  it('returns null for missing optional fields and numbers for whole and zero costs', async () => {
    const p = await register(userA);
    const empty = await add(userA, p, { repair_date: '2026-03-01' });
    const whole = await add(userA, p, { repair_date: '2026-03-02', cost: 100 });
    const zero = await add(userA, p, { repair_date: '2026-03-03', cost: 0 });
    const half = await add(userA, p, { repair_date: '2026-03-04', cost: 12.5 });
    const items = (await list(userA, p)).items as Item[];
    const byId = (id: number) => items.find((i) => i.repair_id === id);
    expect(byId(empty)).toMatchObject({ description: null, cost: null, service_center: null });
    expect(byId(whole)?.cost).toBe(100);
    expect(byId(zero)?.cost).toBe(0);
    expect(byId(half)?.cost).toBe(12.5);
  });

  it('sorts by repair_date descending, then repair_id descending', async () => {
    const p = await register(userA);
    const a = await add(userA, p, { repair_date: '2026-02-01' });
    const b = await add(userA, p, { repair_date: '2026-05-20' });
    const c = await add(userA, p, { repair_date: '2026-03-15' });
    const d = await add(userA, p, { repair_date: '2026-05-20' });
    const e = await add(userA, p, { repair_date: '2026-06-16' });
    const f = await add(userA, p, { repair_date: '2026-01-15' });
    const res = await list(userA, p);
    expect(res).toMatchObject({ ok: true });
    const items = res.items as Item[];
    expect(items.map((i) => i.repair_id)).toEqual([e, d, b, c, a, f]);
    expect(items.map((i) => i.repair_date)).toEqual([
      '2026-06-16',
      '2026-05-20',
      '2026-05-20',
      '2026-03-15',
      '2026-02-01',
      '2026-01-15',
    ]);
  });

  it('lists only the repairs of the requested product', async () => {
    const p1 = await register(userA);
    const p2 = await register(userA);
    const r1 = await add(userA, p1, { repair_date: '2026-04-01' });
    const r2 = await add(userA, p2, { repair_date: '2026-04-02' });
    const items = (await list(userA, p1)).items as Item[];
    expect(items.map((i) => i.repair_id)).toEqual([r1]);
    expect(items.map((i) => i.repair_id)).not.toContain(r2);
  });

  it("returns PRODUCT_NOT_FOUND for another user's product, logs FLOW_5 and leaks nothing", async () => {
    const pb = await register(userB);
    await add(userB, pb, { repair_date: '2026-04-05', description: 'secret', cost: 10 });
    const logs = await logCount(userA, 'PRODUCT_NOT_FOUND');
    const res = await list(userA, pb);
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    expect(res.items ?? null).toBeNull();
    expect(await logCount(userA, 'PRODUCT_NOT_FOUND')).toBe(logs + 1);

    const own = await list(userB, pb);
    expect(own).toMatchObject({ ok: true });
    expect(own.items).toHaveLength(1);
  });

  it('RLS hides repair rows of another user', async () => {
    const pb = await register(userB);
    await add(userB, pb, { repair_date: '2026-04-06' });
    const seen = rows<{ n: number }>(
      await db
        .asUser(userA)
        .query(`SELECT count(*)::int AS n FROM public.repair_history WHERE product_id = $1`, [pb]),
    )[0].n;
    expect(seen).toBe(0);
  });

  it('returns PRODUCT_NOT_FOUND for a non-existent product', async () => {
    const res = await list(userA, 987654321);
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
  });

  it('returns PRODUCT_NOT_FOUND for a deleted product', async () => {
    const p = await register(userA);
    await add(userA, p, { repair_date: '2026-04-07' });
    expect(await db.asUser(userA).rpc('delete_product', { p_product_id: p })).toMatchObject({ ok: true });
    const res = await list(userA, p);
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
  });

  it('without a session returns UNAUTHENTICATED and logs nothing', async () => {
    const p = await register(userA);
    const logs = await totalLogs();
    const res = await db.asAnon().rpc('list_repairs', { p_product_id: p });
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await totalLogs()).toBe(logs);
  });
});
