import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const UNTIL = '20260701000002';
const OTHER_BUCKET = 'e1-01-other';

const insertObject = (db: Db, userId: string, bucket: string, name: string) =>
  db.asUser(userId).query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`, [bucket, name]);

const countObject = async (db: Db, bucket: string, name: string): Promise<number> =>
  rows<{ n: number }>(
    await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = $1 AND name = $2`, [bucket, name]),
  )[0].n;

describe('E1-01 receipts bucket and storage policies', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    db = await createTestDb({ until: UNTIL });
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    await db.query(
      `INSERT INTO storage.buckets (id, name, public) VALUES ($1, $1, false) ON CONFLICT DO NOTHING`,
      [OTHER_BUCKET],
    );
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('bucket receipts is private, 2 MB, jpeg and png only', async () => {
    const r = rows<{ id: string; name: string; public: boolean; file_size_limit: number; mimes: string[] }>(
      await db.query(
        `SELECT id::text AS id, name::text AS name, public, file_size_limit::int AS file_size_limit,
                allowed_mime_types::text[] AS mimes
         FROM storage.buckets WHERE id = 'receipts'`,
      ),
    );
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ id: 'receipts', name: 'receipts', public: false, file_size_limit: 2097152 });
    expect([...r[0].mimes].sort()).toEqual(['image/jpeg', 'image/png']);
  });

  it('user can upload under own uid prefix in receipts', async () => {
    await insertObject(db, userA, 'receipts', `${userA}/own.jpg`);
    expect(await countObject(db, 'receipts', `${userA}/own.jpg`)).toBe(1);
  });

  it('user can upload under a nested folder of own prefix', async () => {
    await insertObject(db, userA, 'receipts', `${userA}/sub/nested.jpg`);
    expect(await countObject(db, 'receipts', `${userA}/sub/nested.jpg`)).toBe(1);
  });

  it('user cannot upload under another user prefix', async () => {
    await expect(insertObject(db, userA, 'receipts', `${userB}/forged.jpg`)).rejects.toThrow();
    expect(await countObject(db, 'receipts', `${userB}/forged.jpg`)).toBe(0);
  });

  it('user cannot upload to the bucket root or a non-uid folder', async () => {
    await expect(insertObject(db, userA, 'receipts', 'root.jpg')).rejects.toThrow();
    await expect(insertObject(db, userA, 'receipts', `x${userA}/prefixed.jpg`)).rejects.toThrow();
    await expect(insertObject(db, userA, 'receipts', `shared/${userA}/deep.jpg`)).rejects.toThrow();
  });

  it('receipts policies do not apply to other buckets', async () => {
    await expect(insertObject(db, userA, OTHER_BUCKET, `${userA}/elsewhere.jpg`)).rejects.toThrow();
    expect(await countObject(db, OTHER_BUCKET, `${userA}/elsewhere.jpg`)).toBe(0);
    await db.query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`, [
      OTHER_BUCKET,
      `${userA}/seeded.jpg`,
    ]);
    const seen = rows<unknown>(
      await db
        .asUser(userA)
        .query(`SELECT name FROM storage.objects WHERE bucket_id = $1`, [OTHER_BUCKET]),
    );
    expect(seen).toHaveLength(0);
  });

  it('user sees only own receipts objects', async () => {
    await insertObject(db, userB, 'receipts', `${userB}/b.jpg`);
    const a = rows<{ name: string }>(
      await db.asUser(userA).query(`SELECT name::text AS name FROM storage.objects WHERE bucket_id = 'receipts'`),
    );
    expect(a.map((x) => x.name)).toContain(`${userA}/own.jpg`);
    expect(a.every((x) => x.name.startsWith(`${userA}/`))).toBe(true);
    const b = rows<{ name: string }>(
      await db.asUser(userB).query(`SELECT name::text AS name FROM storage.objects WHERE bucket_id = 'receipts'`),
    );
    expect(b.map((x) => x.name)).toContain(`${userB}/b.jpg`);
    expect(b.every((x) => x.name.startsWith(`${userB}/`))).toBe(true);
  });

  it('user can delete own receipts object', async () => {
    await insertObject(db, userA, 'receipts', `${userA}/to-delete.jpg`);
    await db
      .asUser(userA)
      .query(`DELETE FROM storage.objects WHERE bucket_id = 'receipts' AND name = $1`, [`${userA}/to-delete.jpg`]);
    expect(await countObject(db, 'receipts', `${userA}/to-delete.jpg`)).toBe(0);
  });

  it('user cannot delete another user receipts object', async () => {
    await db
      .asUser(userA)
      .query(`DELETE FROM storage.objects WHERE bucket_id = 'receipts' AND name = $1`, [`${userB}/b.jpg`])
      .catch(() => undefined);
    expect(await countObject(db, 'receipts', `${userB}/b.jpg`)).toBe(1);
  });

  it('anon cannot read or upload receipts', async () => {
    const seen = rows<unknown>(
      await db.asAnon().query(`SELECT name FROM storage.objects WHERE bucket_id = 'receipts'`),
    );
    expect(seen).toHaveLength(0);
    await expect(
      db.asAnon().query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('receipts', $1)`, [`${userA}/anon.jpg`]),
    ).rejects.toThrow();
    expect(await countObject(db, 'receipts', `${userA}/anon.jpg`)).toBe(0);
  });

  it('anon cannot delete receipts objects', async () => {
    await db
      .asAnon()
      .query(`DELETE FROM storage.objects WHERE bucket_id = 'receipts' AND name = $1`, [`${userA}/own.jpg`])
      .catch(() => undefined);
    expect(await countObject(db, 'receipts', `${userA}/own.jpg`)).toBe(1);
  });
});
