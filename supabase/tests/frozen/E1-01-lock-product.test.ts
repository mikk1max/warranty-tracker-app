import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const UNTIL = '20260701000002';

describe('E1-01 lock_product', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let productA: number;
  let productB: number;

  const lock = (scope: ReturnType<Db['asUser']>, id: number) =>
    scope.query(`SELECT public.lock_product(p_product_id => $1::bigint)`, [id]);

  beforeAll(async () => {
    db = await createTestDb({ until: UNTIL });
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    const ins = async (u: string) =>
      rows<{ product_id: number }>(
        await db
          .asUser(u)
          .query(
            `INSERT INTO public.products (brand, model, purchase_date, receipt_path)
             VALUES ('Lock', 'L1', '2026-01-15', $1) RETURNING product_id::int AS product_id`,
            [`${u}/lock.jpg`],
          ),
      )[0].product_id;
    productA = await ins(userA);
    productB = await ins(userB);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('exists with a bigint p_product_id parameter', async () => {
    const r = rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.proname = 'lock_product'
           AND p.proargnames[1] = 'p_product_id' AND p.proargtypes[0] = 'bigint'::regtype::oid`,
      ),
    );
    expect(r[0].n).toBeGreaterThanOrEqual(1);
  });

  it('locks own product without error', async () => {
    await expect(lock(db.asUser(userA), productA)).resolves.toBeTruthy();
    await expect(lock(db.asUser(userB), productB)).resolves.toBeTruthy();
  });

  it('works inside a transaction that then updates the product', async () => {
    await db.asUser(userA).query(`
      WITH l AS (SELECT public.lock_product(p_product_id => ${productA}::bigint))
      UPDATE public.products SET model = 'locked-upd' WHERE product_id = ${productA} AND EXISTS (SELECT 1 FROM l)`);
    const r = rows<{ model: string }>(
      await db.query(`SELECT model FROM public.products WHERE product_id = $1`, [productA]),
    );
    expect(r[0].model).toBe('locked-upd');
  });

  it("raises PRODUCT_NOT_FOUND for another user's product", async () => {
    await expect(lock(db.asUser(userA), productB)).rejects.toThrow(/PRODUCT_NOT_FOUND/);
    await expect(lock(db.asUser(userB), productA)).rejects.toThrow(/PRODUCT_NOT_FOUND/);
  });

  it('raises PRODUCT_NOT_FOUND for a non-existent product', async () => {
    await expect(lock(db.asUser(userA), 987654321)).rejects.toThrow(/PRODUCT_NOT_FOUND/);
  });

  it('raises PRODUCT_NOT_FOUND for a deleted product', async () => {
    const id = rows<{ product_id: number }>(
      await db
        .asUser(userA)
        .query(
          `INSERT INTO public.products (brand, model, purchase_date, receipt_path)
           VALUES ('Gone', 'G', '2026-01-31', $1) RETURNING product_id::int AS product_id`,
          [`${userA}/gone.jpg`],
        ),
    )[0].product_id;
    await expect(lock(db.asUser(userA), id)).resolves.toBeTruthy();
    await db.asUser(userA).query(`DELETE FROM public.products WHERE product_id = $1`, [id]);
    await expect(lock(db.asUser(userA), id)).rejects.toThrow(/PRODUCT_NOT_FOUND/);
  });

  it('anon gets PRODUCT_NOT_FOUND or no access, never a lock', async () => {
    await expect(lock(db.asAnon(), productA)).rejects.toThrow();
  });

  it('has no explicit user filter: service role (RLS bypass) can lock any product', async () => {
    await expect(lock(db.asService(), productA)).resolves.toBeTruthy();
    await expect(lock(db.asService(), productB)).resolves.toBeTruthy();
    await expect(lock(db.asService(), 987654321)).rejects.toThrow(/PRODUCT_NOT_FOUND/);
  });

  it('does not modify the product row', async () => {
    const before = rows<{ model: string; user_id: string }>(
      await db.query(`SELECT model, user_id::text AS user_id FROM public.products WHERE product_id = $1`, [productB]),
    );
    await lock(db.asUser(userB), productB);
    const after = rows<{ model: string; user_id: string }>(
      await db.query(`SELECT model, user_id::text AS user_id FROM public.products WHERE product_id = $1`, [productB]),
    );
    expect(after[0]).toMatchObject(before[0]);
  });
});
