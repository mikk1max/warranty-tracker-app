import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe('E0-01 PGlite roles and RLS', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    await db.query(`
      CREATE TABLE public.e0_rls_probe (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
        label text NOT NULL
      )`);
    await db.query(`ALTER TABLE public.e0_rls_probe ENABLE ROW LEVEL SECURITY`);
    await db.query(`
      CREATE POLICY e0_rls_probe_own ON public.e0_rls_probe
        FOR ALL TO authenticated
        USING (user_id = auth.uid())
        WITH CHECK (user_id = auth.uid())`);
    await db.query(`INSERT INTO public.e0_rls_probe (user_id, label) VALUES ($1, 'a-1'), ($2, 'b-1')`, [
      userA,
      userB,
    ]);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('createUser returns distinct uuids present in auth.users', async () => {
    expect(userA).toMatch(UUID_RE);
    expect(userB).toMatch(UUID_RE);
    expect(userA).not.toBe(userB);
    const found = rows<{ id: string; email: string | null }>(
      await db.query(`SELECT id::text AS id, email::text AS email FROM auth.users WHERE id IN ($1::uuid, $2::uuid)`, [
        userA,
        userB,
      ]),
    );
    expect(found.map((r) => r.id).sort()).toEqual([userA, userB].sort());
    expect(found.find((r) => r.id === userA)).toMatchObject({ email: 'a@example.com' });
  });

  it('createUser without email still creates a user', async () => {
    const id = await db.createUser();
    expect(id).toMatch(UUID_RE);
    const found = rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM auth.users WHERE id = $1`, [id]));
    expect(found[0].n).toBe(1);
  });

  it('auth.uid() returns the user id inside asUser', async () => {
    const res = rows<{ uid: string | null; role: string }>(
      await db.asUser(userA).query(`SELECT auth.uid()::text AS uid, current_user::text AS role`),
    );
    expect(res[0]).toMatchObject({ uid: userA, role: 'authenticated' });
  });

  it('user sees only own rows', async () => {
    const a = rows<{ label: string }>(await db.asUser(userA).query(`SELECT label FROM public.e0_rls_probe`));
    expect(a.map((r) => r.label)).toEqual(['a-1']);
    const b = rows<{ label: string }>(await db.asUser(userB).query(`SELECT label FROM public.e0_rls_probe`));
    expect(b.map((r) => r.label)).toEqual(['b-1']);
  });

  it('user inserts own row with user_id defaulting to auth.uid()', async () => {
    await db.asUser(userA).query(`INSERT INTO public.e0_rls_probe (label) VALUES ('a-2')`);
    const r = rows<{ user_id: string }>(
      await db.query(`SELECT user_id::text AS user_id FROM public.e0_rls_probe WHERE label = 'a-2'`),
    );
    expect(r).toHaveLength(1);
    expect(r[0].user_id).toBe(userA);
  });

  it('user cannot insert a row for another user', async () => {
    await expect(
      db.asUser(userA).query(`INSERT INTO public.e0_rls_probe (user_id, label) VALUES ($1, 'forged')`, [userB]),
    ).rejects.toThrow();
    const r = rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.e0_rls_probe WHERE label = 'forged'`),
    );
    expect(r[0].n).toBe(0);
  });

  it('user cannot update or delete rows of another user', async () => {
    await db.asUser(userA).query(`UPDATE public.e0_rls_probe SET label = 'hacked' WHERE label = 'b-1'`);
    await db.asUser(userA).query(`DELETE FROM public.e0_rls_probe WHERE label = 'b-1'`);
    const r = rows<{ label: string }>(
      await db.query(`SELECT label FROM public.e0_rls_probe WHERE user_id = $1`, [userB]),
    );
    expect(r.map((x) => x.label)).toEqual(['b-1']);
  });

  it('user cannot move own row to another user', async () => {
    await expect(
      db.asUser(userA).query(`UPDATE public.e0_rls_probe SET user_id = $1 WHERE label = 'a-1'`, [userB]),
    ).rejects.toThrow();
    const r = rows<{ user_id: string }>(
      await db.query(`SELECT user_id::text AS user_id FROM public.e0_rls_probe WHERE label = 'a-1'`),
    );
    expect(r[0].user_id).toBe(userA);
  });

  it('anon sees no rows and cannot insert', async () => {
    const r = rows<unknown>(await db.asAnon().query(`SELECT * FROM public.e0_rls_probe`));
    expect(r).toHaveLength(0);
    await expect(
      db.asAnon().query(`INSERT INTO public.e0_rls_probe (user_id, label) VALUES ($1, 'anon')`, [userA]),
    ).rejects.toThrow();
  });

  it('auth.uid() is null for anon', async () => {
    const r = rows<{ uid: string | null; role: string }>(
      await db.asAnon().query(`SELECT auth.uid()::text AS uid, current_user::text AS role`),
    );
    expect(r[0]).toMatchObject({ uid: null, role: 'anon' });
  });

  it('role and claims do not leak back to superuser after asUser', async () => {
    await db.asUser(userA).query(`SELECT 1`);
    const who = rows<{ role: string; uid: string | null }>(
      await db.query(`SELECT current_user::text AS role, auth.uid()::text AS uid`),
    );
    expect(who[0].role).not.toBe('authenticated');
    expect(who[0].uid).toBeNull();
    const all = rows<{ label: string }>(await db.query(`SELECT label FROM public.e0_rls_probe ORDER BY id`));
    expect(all.map((r) => r.label)).toEqual(expect.arrayContaining(['a-1', 'b-1']));
  });

  it('asUser after another asUser sees only its own rows', async () => {
    await db.asUser(userA).query(`SELECT 1`);
    const b = rows<{ user_id: string }>(
      await db.asUser(userB).query(`SELECT user_id::text AS user_id FROM public.e0_rls_probe`),
    );
    expect(b.length).toBeGreaterThan(0);
    expect(b.every((r) => r.user_id === userB)).toBe(true);
  });

  it('a failing asUser query does not leave the role set', async () => {
    await expect(db.asUser(userA).query(`SELECT * FROM public.no_such_table_e0`)).rejects.toThrow();
    const who = rows<{ role: string }>(await db.query(`SELECT current_user::text AS role`));
    expect(who[0].role).not.toBe('authenticated');
    const all = rows<{ n: number }>(
      await db.query(`SELECT count(DISTINCT user_id)::int AS n FROM public.e0_rls_probe`),
    );
    expect(all[0].n).toBe(2);
  });

  it('asService bypasses RLS', async () => {
    const who = rows<{ role: string }>(await db.asService().query(`SELECT current_user::text AS role`));
    expect(who[0].role).toBe('service_role');
    const r = rows<{ user_id: string }>(
      await db.asService().query(`SELECT user_id::text AS user_id FROM public.e0_rls_probe`),
    );
    expect(r.map((x) => x.user_id)).toEqual(expect.arrayContaining([userA, userB]));
  });

  it('roles have the expected attributes', async () => {
    const r = rows<{ rolname: string; rolbypassrls: boolean; rolinherit: boolean }>(
      await db.query(
        `SELECT rolname::text AS rolname, rolbypassrls, rolinherit FROM pg_roles
         WHERE rolname IN ('anon', 'authenticated', 'service_role')`,
      ),
    );
    expect(r).toHaveLength(3);
    expect(r.find((x) => x.rolname === 'authenticated')).toMatchObject({ rolbypassrls: false, rolinherit: false });
    expect(r.find((x) => x.rolname === 'anon')).toMatchObject({ rolbypassrls: false });
    expect(r.find((x) => x.rolname === 'service_role')).toMatchObject({ rolbypassrls: true });
  });

  it('migrate() is idempotent once all migrations are applied', async () => {
    const applied = await db.migrate();
    expect(Array.isArray(applied)).toBe(true);
    expect(applied).toHaveLength(0);
  });
});
