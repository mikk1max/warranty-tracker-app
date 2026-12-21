import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E1-04 delete_product', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const register = async (uid: string, file = 'receipt.jpg') => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: {
        brand: 'Philips',
        model: 'HD9252',
        purchase_date: '2026-03-01',
        receipt_path: `${uid}/${file}`,
      },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const del = (uid: string, id: number) => db.asUser(uid).rpc('delete_product', { p_product_id: id });

  const exists = async (id: number) =>
    rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.products WHERE product_id = $1`, [id]),
    )[0].n === 1;

  const logCount = async (uid: string, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id = $1 AND flow = 'FLOW_8' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  const allLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('deletes the product and returns {ok:true, receipt_path}', async () => {
    const id = await register(userA, 'to-delete.jpg');
    const logs = await allLogs();
    const res = await del(userA, id);
    expect(res).toMatchObject({ ok: true, receipt_path: `${userA}/to-delete.jpg` });
    expect(await exists(id)).toBe(false);
    expect(await allLogs()).toBe(logs);
  });

  it('the deleted product disappears from list_products and get_product', async () => {
    const keep = await register(userA, 'keep.jpg');
    const id = await register(userA, 'gone.jpg');
    expect(await del(userA, id)).toMatchObject({ ok: true });

    const list = await db.asUser(userA).rpc('list_products', { p_now: NOW });
    expect(list).toMatchObject({ ok: true });
    const ids = (list.items as { product_id: number }[]).map((i) => i.product_id);
    expect(ids).not.toContain(id);
    expect(ids).toContain(keep);

    const got = await db.asUser(userA).rpc('get_product', { p_product_id: id, p_now: NOW });
    expect(got).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
  });

  it('deletes only the given product', async () => {
    const a1 = await register(userA, 'a1.jpg');
    const a2 = await register(userA, 'a2.jpg');
    const b1 = await register(userB, 'b1.jpg');
    expect(await del(userA, a1)).toMatchObject({ ok: true });
    expect(await exists(a1)).toBe(false);
    expect(await exists(a2)).toBe(true);
    expect(await exists(b1)).toBe(true);
  });

  it('deleting twice: the second call gives PRODUCT_NOT_FOUND and is logged as FLOW_8', async () => {
    const id = await register(userA, 'twice.jpg');
    expect(await del(userA, id)).toMatchObject({ ok: true });
    const before = await logCount(userA, 'PRODUCT_NOT_FOUND');
    const res = await del(userA, id);
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    expect(res.receipt_path ?? null).toBeNull();
    expect(await logCount(userA, 'PRODUCT_NOT_FOUND')).toBe(before + 1);
  });

  it('a non-existent product gives PRODUCT_NOT_FOUND', async () => {
    const before = await logCount(userA, 'PRODUCT_NOT_FOUND');
    const res = await del(userA, 987654321);
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    expect(await logCount(userA, 'PRODUCT_NOT_FOUND')).toBe(before + 1);
  });

  it("another user's product gives PRODUCT_NOT_FOUND, stays in place, and its receipt path is not revealed", async () => {
    const id = await register(userA, 'private.jpg');
    const before = await logCount(userB, 'PRODUCT_NOT_FOUND');
    const res = await del(userB, id);
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    expect(res.receipt_path ?? null).toBeNull();
    expect(await exists(id)).toBe(true);
    expect(await logCount(userB, 'PRODUCT_NOT_FOUND')).toBe(before + 1);

    const got = await db.asUser(userA).rpc('get_product', { p_product_id: id, p_now: NOW });
    expect(got).toMatchObject({ ok: true, product: { product_id: id } });
  });

  it('user B cannot delete the product through a direct DELETE either', async () => {
    const id = await register(userA, 'direct.jpg');
    try {
      await db.asUser(userB).query(`DELETE FROM public.products WHERE product_id = $1`, [id]);
    } catch {
      // a permission error is also acceptable
    }
    expect(await exists(id)).toBe(true);
  });

  it('without a session returns UNAUTHENTICATED, deletes nothing and logs nothing', async () => {
    const id = await register(userA, 'anon.jpg');
    const logs = await allLogs();
    const res = await db.asAnon().rpc('delete_product', { p_product_id: id });
    expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
    expect(await exists(id)).toBe(true);
    expect(await allLogs()).toBe(logs);
  });

  it('unexpected database error returns TRANSACTION_FAILED, logs FLOW_8 and keeps the product', async () => {
    const id = await register(userA, 'fail.jpg');
    await db.query(`
      CREATE OR REPLACE FUNCTION public.e1_04_fail_delete() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated failure'; END $$
    `);
    await db.query(`
      CREATE TRIGGER e1_04_fail_delete BEFORE DELETE ON public.products
        FOR EACH ROW EXECUTE FUNCTION public.e1_04_fail_delete()
    `);
    try {
      const before = await logCount(userA, 'TRANSACTION_FAILED');
      const res = await del(userA, id);
      expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
      expect(res.receipt_path ?? null).toBeNull();
      expect(await exists(id)).toBe(true);
      expect(await logCount(userA, 'TRANSACTION_FAILED')).toBe(before + 1);
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS e1_04_fail_delete ON public.products`);
    }

    expect(await del(userA, id)).toMatchObject({ ok: true, receipt_path: `${userA}/fail.jpg` });
    expect(await exists(id)).toBe(false);
  });
});
