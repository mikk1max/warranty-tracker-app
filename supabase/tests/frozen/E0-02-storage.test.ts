import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const BUCKET = 'e0-02-probe';

describe('E0-02 storage mock', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    db = await createTestDb({ until: '20260701000000' });
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    await db.query(
      `INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
       VALUES ($1, $1, false, 2097152, ARRAY['image/jpeg', 'image/png'])`,
      [BUCKET],
    );
    await db.query(`
      CREATE POLICY e0_02_probe_insert ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (bucket_id = '${BUCKET}' AND (storage.foldername(name))[1] = auth.uid()::text)`);
    await db.query(`
      CREATE POLICY e0_02_probe_select ON storage.objects
        FOR SELECT TO authenticated
        USING (bucket_id = '${BUCKET}' AND (storage.foldername(name))[1] = auth.uid()::text)`);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('storage.buckets keeps the bucket settings', async () => {
    const r = rows<{ id: string; name: string; public: boolean; file_size_limit: number; mimes: string[] }>(
      await db.query(
        `SELECT id::text AS id, name::text AS name, public, file_size_limit::int AS file_size_limit,
                allowed_mime_types::text[] AS mimes
         FROM storage.buckets WHERE id = $1`,
        [BUCKET],
      ),
    );
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ id: BUCKET, name: BUCKET, public: false, file_size_limit: 2097152 });
    expect(r[0].mimes).toEqual(expect.arrayContaining(['image/jpeg', 'image/png']));
  });

  it('storage.objects has row level security enabled', async () => {
    const r = rows<{ relrowsecurity: boolean }>(
      await db.query(
        `SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'storage' AND c.relname = 'objects'`,
      ),
    );
    expect(r).toHaveLength(1);
    expect(r[0].relrowsecurity).toBe(true);
  });

  it('storage.objects has the expected columns', async () => {
    const r = rows<{ column_name: string }>(
      await db.query(
        `SELECT column_name::text AS column_name FROM information_schema.columns
         WHERE table_schema = 'storage' AND table_name = 'objects'`,
      ),
    );
    expect(r.map((x) => x.column_name)).toEqual(
      expect.arrayContaining(['id', 'bucket_id', 'name', 'owner', 'created_at']),
    );
  });

  it('storage.foldername returns folder parts without the file name', async () => {
    const r = rows<{ a: string[]; b: string[]; c: string[] }>(
      await db.query(
        `SELECT storage.foldername('u1/file.jpg') AS a,
                storage.foldername('u1/sub/file.jpg') AS b,
                storage.foldername('file.jpg') AS c`,
      ),
    );
    expect(r[0].a).toEqual(['u1']);
    expect(r[0].b).toEqual(['u1', 'sub']);
    expect(r[0].c ?? []).toEqual([]);
  });

  it('storage.foldername first element is the uid prefix', async () => {
    const r = rows<{ first: string }>(
      await db.query(`SELECT (storage.foldername($1))[1] AS first`, [`${userA}/abc.jpg`]),
    );
    expect(r[0].first).toBe(userA);
  });

  it('user can insert an object under own uid prefix', async () => {
    await db.asUser(userA).query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`, [
      BUCKET,
      `${userA}/own.jpg`,
    ]);
    const r = rows<{ n: number; has_id: boolean; has_created: boolean }>(
      await db.query(
        `SELECT count(*)::int AS n, bool_and(id IS NOT NULL) AS has_id, bool_and(created_at IS NOT NULL) AS has_created
         FROM storage.objects WHERE bucket_id = $1 AND name = $2`,
        [BUCKET, `${userA}/own.jpg`],
      ),
    );
    expect(r[0]).toMatchObject({ n: 1, has_id: true, has_created: true });
  });

  it('user cannot insert an object under another user prefix', async () => {
    await expect(
      db.asUser(userA).query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`, [
        BUCKET,
        `${userB}/forged.jpg`,
      ]),
    ).rejects.toThrow();
    const r = rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE name = $1`, [`${userB}/forged.jpg`]),
    );
    expect(r[0].n).toBe(0);
  });

  it('user cannot insert an object without a folder', async () => {
    await expect(
      db.asUser(userA).query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, 'root.jpg')`, [BUCKET]),
    ).rejects.toThrow();
  });

  it('user sees only own objects', async () => {
    await db.asUser(userB).query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`, [
      BUCKET,
      `${userB}/b.jpg`,
    ]);
    const a = rows<{ name: string }>(
      await db.asUser(userA).query(`SELECT name::text AS name FROM storage.objects WHERE bucket_id = $1`, [BUCKET]),
    );
    expect(a.map((x) => x.name)).toContain(`${userA}/own.jpg`);
    expect(a.every((x) => x.name.startsWith(`${userA}/`))).toBe(true);
    const b = rows<{ name: string }>(
      await db.asUser(userB).query(`SELECT name::text AS name FROM storage.objects WHERE bucket_id = $1`, [BUCKET]),
    );
    expect(b.map((x) => x.name)).toContain(`${userB}/b.jpg`);
    expect(b.every((x) => x.name.startsWith(`${userB}/`))).toBe(true);
  });

  it('anon cannot insert objects', async () => {
    await expect(
      db.asAnon().query(`INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`, [
        BUCKET,
        `${userA}/anon.jpg`,
      ]),
    ).rejects.toThrow();
  });

  it('service role bypasses storage RLS', async () => {
    const r = rows<{ name: string }>(
      await db.asService().query(`SELECT name::text AS name FROM storage.objects WHERE bucket_id = $1`, [BUCKET]),
    );
    expect(r.map((x) => x.name)).toEqual(expect.arrayContaining([`${userA}/own.jpg`, `${userB}/b.jpg`]));
  });
});

describe('E0-02 mock lives only in test support', () => {
  it('migration files do not define storage, cron, net or vault mocks', () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql'));
    const mock =
      /CREATE\s+(SCHEMA|TABLE|(OR\s+REPLACE\s+)?FUNCTION)\s+(IF\s+NOT\s+EXISTS\s+)?"?(storage|cron|net|vault)"?(\.|\s|;)/i;
    for (const f of files) {
      expect(readFileSync(join(dir, f), 'utf8'), f).not.toMatch(mock);
    }
  });
});
