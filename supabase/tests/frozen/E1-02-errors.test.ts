import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E1-02 register_product: session and unexpected errors', () => {
  let db: Db;
  let userA: string;

  const payload = (uid: string) => ({
    brand: 'Philips',
    model: 'HD9252',
    purchase_date: '2026-03-01',
    receipt_path: `${uid}/air-fryer.jpg`,
  });

  const count = async (sql: string, params?: unknown[]) =>
    rows<{ n: number }>(await db.query(sql, params))[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('without a session returns UNAUTHENTICATED, writes nothing and logs nothing', async () => {
    const products = await count(`SELECT count(*)::int AS n FROM public.products`);
    const logs = await count(`SELECT count(*)::int AS n FROM public.error_logs`);
    const res = await db.asAnon().rpc('register_product', { p: payload(userA), p_now: NOW });
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await count(`SELECT count(*)::int AS n FROM public.products`)).toBe(products);
    expect(await count(`SELECT count(*)::int AS n FROM public.error_logs`)).toBe(logs);
  });

  it('invalid payload without a session is still UNAUTHENTICATED and not logged', async () => {
    const logs = await count(`SELECT count(*)::int AS n FROM public.error_logs`);
    const res = await db.asAnon().rpc('register_product', { p: { brand: '' }, p_now: NOW });
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await count(`SELECT count(*)::int AS n FROM public.error_logs`)).toBe(logs);
  });

  it('unexpected database error returns TRANSACTION_FAILED, logs FLOW_1 and stores no product', async () => {
    await db.query(`
      CREATE OR REPLACE FUNCTION public.e1_02_fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated failure'; END $$
    `);
    await db.query(`
      CREATE TRIGGER e1_02_fail_insert BEFORE INSERT ON public.products
        FOR EACH ROW EXECUTE FUNCTION public.e1_02_fail_insert()
    `);
    try {
      const products = await count(`SELECT count(*)::int AS n FROM public.products`);
      const logs = await count(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id = $1 AND flow = 'FLOW_1' AND error_code = 'TRANSACTION_FAILED'`,
        [userA],
      );
      const res = await db.asUser(userA).rpc('register_product', { p: payload(userA), p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
      expect(res.product_id ?? null).toBeNull();
      expect(await count(`SELECT count(*)::int AS n FROM public.products`)).toBe(products);
      expect(
        await count(
          `SELECT count(*)::int AS n FROM public.error_logs
           WHERE user_id = $1 AND flow = 'FLOW_1' AND error_code = 'TRANSACTION_FAILED'`,
          [userA],
        ),
      ).toBe(logs + 1);
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS e1_02_fail_insert ON public.products`);
    }

    const ok = await db.asUser(userA).rpc('register_product', { p: payload(userA), p_now: NOW });
    expect(ok).toMatchObject({ ok: true, product_id: expect.any(Number) });
  });
});
