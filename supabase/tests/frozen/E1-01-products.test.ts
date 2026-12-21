import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const UNTIL = '20260701000002';

async function insertProduct(
  db: Db,
  userId: string,
  brand: string,
  extra: { model?: string; receipt_path?: string } = {},
): Promise<number> {
  const res = rows<{ product_id: number }>(
    await db
      .asUser(userId)
      .query(
        `INSERT INTO public.products (brand, model, purchase_date, receipt_path)
         VALUES ($1, $2, '2026-01-15', $3) RETURNING product_id::int AS product_id`,
        [brand, extra.model ?? 'M1', extra.receipt_path ?? `${userId}/r-${brand}.jpg`],
      ),
  );
  return res[0].product_id;
}

describe('E1-01 products table', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    db = await createTestDb({ until: UNTIL });
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('has the expected columns and types', async () => {
    const cols = rows<{ column_name: string; data_type: string; is_nullable: string }>(
      await db.query(
        `SELECT column_name::text AS column_name, data_type::text AS data_type, is_nullable::text AS is_nullable
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'products'`,
      ),
    );
    const by = (n: string) => cols.find((c) => c.column_name === n);
    expect(by('product_id')).toMatchObject({ data_type: 'bigint', is_nullable: 'NO' });
    expect(by('user_id')).toMatchObject({ data_type: 'uuid', is_nullable: 'NO' });
    expect(by('brand')).toMatchObject({ is_nullable: 'NO' });
    expect(by('model')).toMatchObject({ is_nullable: 'NO' });
    expect(by('serial_number')).toMatchObject({ is_nullable: 'YES' });
    expect(by('store_name')).toMatchObject({ is_nullable: 'YES' });
    expect(by('purchase_date')).toMatchObject({ data_type: 'date', is_nullable: 'NO' });
    expect(by('receipt_path')).toMatchObject({ data_type: 'text', is_nullable: 'NO' });
    expect(by('created_at')).toMatchObject({ data_type: 'timestamp with time zone' });
  });

  it('product_id is generated always as identity', async () => {
    const r = rows<{ is_identity: string; identity_generation: string | null }>(
      await db.query(
        `SELECT is_identity::text AS is_identity, identity_generation::text AS identity_generation
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'products' AND column_name = 'product_id'`,
      ),
    );
    expect(r[0]).toMatchObject({ is_identity: 'YES', identity_generation: 'ALWAYS' });
    await expect(
      db
        .asUser(userA)
        .query(
          `INSERT INTO public.products (product_id, brand, model, purchase_date, receipt_path)
           VALUES (424242, 'X', 'Y', '2026-01-01', $1)`,
          [`${userA}/x.jpg`],
        ),
    ).rejects.toThrow();
  });

  it('has row level security enabled', async () => {
    const r = rows<{ relrowsecurity: boolean }>(
      await db.query(
        `SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = 'products'`,
      ),
    );
    expect(r[0].relrowsecurity).toBe(true);
  });

  it('insert as user defaults user_id to auth.uid() and sets created_at', async () => {
    const id = await insertProduct(db, userA, 'DefaultsBrand');
    const r = rows<{ user_id: string; has_created: boolean }>(
      await db.query(
        `SELECT user_id::text AS user_id, created_at IS NOT NULL AS has_created FROM public.products WHERE product_id = $1`,
        [id],
      ),
    );
    expect(r[0]).toMatchObject({ user_id: userA, has_created: true });
  });

  it('product ids increase', async () => {
    const a = await insertProduct(db, userA, 'Seq1');
    const b = await insertProduct(db, userA, 'Seq2');
    expect(b).toBeGreaterThan(a);
  });

  it('brand and model accept 255 characters and reject 256', async () => {
    await insertProduct(db, userA, 'b'.repeat(255), { model: 'm'.repeat(255) });
    await expect(insertProduct(db, userA, 'b'.repeat(256))).rejects.toThrow();
    await expect(insertProduct(db, userA, 'LongModel', { model: 'm'.repeat(256) })).rejects.toThrow();
  });

  it('serial_number and store_name are limited to 255 characters', async () => {
    const ok = (col: string, len: number) =>
      db
        .asUser(userA)
        .query(
          `INSERT INTO public.products (brand, model, purchase_date, receipt_path, ${col})
           VALUES ('Len', 'L', '2026-01-01', $1, $2)`,
          [`${userA}/len.jpg`, 'x'.repeat(len)],
        );
    await expect(ok('serial_number', 255)).resolves.toBeTruthy();
    await expect(ok('serial_number', 256)).rejects.toThrow();
    await expect(ok('store_name', 255)).resolves.toBeTruthy();
    await expect(ok('store_name', 256)).rejects.toThrow();
  });

  it('requires brand, model, purchase_date and receipt_path', async () => {
    const ins = (cols: string, vals: string) =>
      db.asUser(userA).query(`INSERT INTO public.products (${cols}) VALUES (${vals})`);
    await expect(ins('model, purchase_date, receipt_path', `'M', '2026-01-01', 'p'`)).rejects.toThrow();
    await expect(ins('brand, purchase_date, receipt_path', `'B', '2026-01-01', 'p'`)).rejects.toThrow();
    await expect(ins('brand, model, receipt_path', `'B', 'M', 'p'`)).rejects.toThrow();
    await expect(ins('brand, model, purchase_date', `'B', 'M', '2026-01-01'`)).rejects.toThrow();
  });

  it('user sees only own products', async () => {
    const a = await insertProduct(db, userA, 'VisibleA');
    const b = await insertProduct(db, userB, 'VisibleB');
    const seenA = rows<{ product_id: number; user_id: string }>(
      await db.asUser(userA).query(`SELECT product_id::int AS product_id, user_id::text AS user_id FROM public.products`),
    );
    expect(seenA.map((r) => r.product_id)).toContain(a);
    expect(seenA.map((r) => r.product_id)).not.toContain(b);
    expect(seenA.every((r) => r.user_id === userA)).toBe(true);
    const direct = rows<unknown>(
      await db.asUser(userA).query(`SELECT * FROM public.products WHERE product_id = $1`, [b]),
    );
    expect(direct).toHaveLength(0);
  });

  it('user cannot insert a product for another user', async () => {
    await expect(
      db
        .asUser(userA)
        .query(
          `INSERT INTO public.products (user_id, brand, model, purchase_date, receipt_path)
           VALUES ($1, 'Forged', 'F', '2026-01-01', $2)`,
          [userB, `${userB}/f.jpg`],
        ),
    ).rejects.toThrow();
    const r = rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.products WHERE brand = 'Forged'`));
    expect(r[0].n).toBe(0);
  });

  it('user can update own product but not another user product', async () => {
    const a = await insertProduct(db, userA, 'UpdA');
    const b = await insertProduct(db, userB, 'UpdB');
    await db.asUser(userA).query(`UPDATE public.products SET model = 'changed' WHERE product_id = $1`, [a]);
    await db.asUser(userA).query(`UPDATE public.products SET model = 'hacked' WHERE product_id = $1`, [b]);
    const r = rows<{ product_id: number; model: string }>(
      await db.query(`SELECT product_id::int AS product_id, model FROM public.products WHERE product_id IN ($1, $2)`, [
        a,
        b,
      ]),
    );
    expect(r.find((x) => x.product_id === a)?.model).toBe('changed');
    expect(r.find((x) => x.product_id === b)?.model).toBe('M1');
  });

  it('user cannot move own product to another user', async () => {
    const a = await insertProduct(db, userA, 'MoveA');
    await expect(
      db.asUser(userA).query(`UPDATE public.products SET user_id = $1 WHERE product_id = $2`, [userB, a]),
    ).rejects.toThrow();
    const r = rows<{ user_id: string }>(
      await db.query(`SELECT user_id::text AS user_id FROM public.products WHERE product_id = $1`, [a]),
    );
    expect(r[0].user_id).toBe(userA);
  });

  it('user can delete own product but not another user product', async () => {
    const a = await insertProduct(db, userA, 'DelA');
    const b = await insertProduct(db, userB, 'DelB');
    await db.asUser(userA).query(`DELETE FROM public.products WHERE product_id = $1`, [b]);
    await db.asUser(userA).query(`DELETE FROM public.products WHERE product_id = $1`, [a]);
    const r = rows<{ product_id: number }>(
      await db.query(`SELECT product_id::int AS product_id FROM public.products WHERE product_id IN ($1, $2)`, [a, b]),
    );
    expect(r.map((x) => x.product_id)).toEqual([b]);
  });

  it('anon sees no products and cannot insert, update or delete', async () => {
    const a = await insertProduct(db, userA, 'AnonTarget');
    const seen = await db
      .asAnon()
      .query(`SELECT * FROM public.products`)
      .then((r) => rows<unknown>(r))
      .catch(() => [] as unknown[]);
    expect(seen).toHaveLength(0);
    await expect(
      db
        .asAnon()
        .query(
          `INSERT INTO public.products (user_id, brand, model, purchase_date, receipt_path)
           VALUES ($1, 'AnonIns', 'A', '2026-01-01', $2)`,
          [userA, `${userA}/anon.jpg`],
        ),
    ).rejects.toThrow();
    await db
      .asAnon()
      .query(`UPDATE public.products SET model = 'anon' WHERE product_id = $1`, [a])
      .catch(() => undefined);
    await db
      .asAnon()
      .query(`DELETE FROM public.products WHERE product_id = $1`, [a])
      .catch(() => undefined);
    const r = rows<{ model: string }>(await db.query(`SELECT model FROM public.products WHERE product_id = $1`, [a]));
    expect(r).toHaveLength(1);
    expect(r[0].model).toBe('M1');
  });

  it('service role sees products of all users', async () => {
    const a = await insertProduct(db, userA, 'SvcA');
    const b = await insertProduct(db, userB, 'SvcB');
    const r = rows<{ product_id: number }>(
      await db.asService().query(`SELECT product_id::int AS product_id FROM public.products`),
    );
    expect(r.map((x) => x.product_id)).toEqual(expect.arrayContaining([a, b]));
  });

  it('deleting the auth user cascades to products', async () => {
    const userC = await db.createUser('c@example.com');
    const c = await insertProduct(db, userC, 'CascadeC');
    await db.query(`DELETE FROM auth.users WHERE id = $1`, [userC]);
    const r = rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.products WHERE product_id = $1`, [c]));
    expect(r[0].n).toBe(0);
  });
});
