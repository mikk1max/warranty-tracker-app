import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

describe('E0-01 functions on PGlite', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('fa@example.com');
    userB = await db.createUser('fb@example.com');

    await db.query(`
      CREATE TABLE public.e0_fn_items (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
        label text NOT NULL
      )`);
    await db.query(`ALTER TABLE public.e0_fn_items ENABLE ROW LEVEL SECURITY`);
    await db.query(`
      CREATE POLICY e0_fn_items_own ON public.e0_fn_items FOR ALL TO authenticated
        USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid())`);

    await db.query(`
      CREATE TABLE public.e0_fn_audit (
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        user_id uuid,
        code text NOT NULL
      )`);
    await db.query(`ALTER TABLE public.e0_fn_audit ENABLE ROW LEVEL SECURITY`);
    await db.query(`REVOKE ALL ON public.e0_fn_audit FROM anon, authenticated`);

    await db.query(`
      CREATE FUNCTION public.e0_write_audit(p_code text) RETURNS jsonb
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
      BEGIN
        INSERT INTO public.e0_fn_audit (user_id, code) VALUES (auth.uid(), p_code);
        RETURN jsonb_build_object('ok', true);
      END $$`);

    await db.query(`
      CREATE FUNCTION public.e0_echo(p_a int, p_b text, p_c int DEFAULT 7) RETURNS jsonb
      LANGUAGE sql AS $$ SELECT jsonb_build_object('a', p_a, 'b', p_b, 'c', p_c, 'uid', auth.uid()) $$`);

    await db.query(`
      CREATE FUNCTION public.e0_noargs() RETURNS jsonb
      LANGUAGE sql AS $$ SELECT jsonb_build_object('ok', true, 'uid', auth.uid()) $$`);

    await db.query(`
      CREATE FUNCTION public.e0_add_item(p_label text, p_fail boolean DEFAULT false) RETURNS jsonb
      LANGUAGE plpgsql AS $$
      DECLARE v_id bigint;
      BEGIN
        INSERT INTO public.e0_fn_items (label) VALUES (p_label) RETURNING id INTO v_id;
        IF p_fail THEN
          RAISE EXCEPTION 'simulated failure';
        END IF;
        RETURN jsonb_build_object('ok', true, 'id', v_id);
      EXCEPTION WHEN OTHERS THEN
        PERFORM public.e0_write_audit('INTERNAL_ERROR');
        RETURN jsonb_build_object('ok', false, 'code', 'INTERNAL_ERROR');
      END $$`);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('rpc passes named arguments regardless of order and returns jsonb', async () => {
    const res = await db.asUser(userA).rpc('e0_echo', { p_b: 'hello', p_a: 5 });
    expect(res).toMatchObject({ a: 5, b: 'hello', c: 7, uid: userA });
  });

  it('rpc passes optional named arguments', async () => {
    const res = await db.asUser(userA).rpc('e0_echo', { p_c: 9, p_a: 1, p_b: 'x' });
    expect(res).toMatchObject({ a: 1, b: 'x', c: 9 });
  });

  it('rpc works without arguments and as anon/service', async () => {
    expect(await db.asUser(userB).rpc('e0_noargs')).toMatchObject({ ok: true, uid: userB });
    expect(await db.asAnon().rpc('e0_noargs')).toMatchObject({ ok: true, uid: null });
    expect(await db.asService().rpc('e0_noargs')).toMatchObject({ ok: true });
  });

  it('rpc on a missing function rejects', async () => {
    await expect(db.asUser(userA).rpc('e0_does_not_exist', {})).rejects.toThrow();
  });

  it('SECURITY DEFINER function writes to a table the caller cannot access', async () => {
    await expect(
      db.asUser(userA).query(`INSERT INTO public.e0_fn_audit (user_id, code) VALUES ($1, 'direct')`, [userA]),
    ).rejects.toThrow();
    await expect(db.asUser(userA).query(`SELECT * FROM public.e0_fn_audit`)).rejects.toThrow();

    const res = await db.asUser(userA).rpc('e0_write_audit', { p_code: 'DEFINER_OK' });
    expect(res).toMatchObject({ ok: true });

    const r = rows<{ user_id: string }>(
      await db.query(`SELECT user_id::text AS user_id FROM public.e0_fn_audit WHERE code = 'DEFINER_OK'`),
    );
    expect(r).toHaveLength(1);
    expect(r[0].user_id).toBe(userA);
  });

  it('invoker function succeeds under RLS', async () => {
    const res = await db.asUser(userA).rpc('e0_add_item', { p_label: 'kept' });
    expect(res).toMatchObject({ ok: true });
    const r = rows<{ user_id: string }>(
      await db.query(`SELECT user_id::text AS user_id FROM public.e0_fn_items WHERE label = 'kept'`),
    );
    expect(r).toHaveLength(1);
    expect(r[0].user_id).toBe(userA);
  });

  it('exception in EXCEPTION block rolls back changes but keeps the handler write', async () => {
    const res = await db.asUser(userB).rpc('e0_add_item', { p_label: 'rolled-back', p_fail: true });
    expect(res).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });

    const items = rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.e0_fn_items WHERE label = 'rolled-back'`),
    );
    expect(items[0].n).toBe(0);

    const audit = rows<{ user_id: string }>(
      await db.query(`SELECT user_id::text AS user_id FROM public.e0_fn_audit WHERE code = 'INTERNAL_ERROR'`),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].user_id).toBe(userB);
  });

  it('default privileges grant table and function access to API roles', async () => {
    const r = rows<{ t: boolean; f: boolean; s: boolean }>(
      await db.query(`SELECT
        has_table_privilege('authenticated', 'public.e0_fn_items', 'SELECT') AS t,
        has_function_privilege('anon', 'public.e0_noargs()', 'EXECUTE') AS f,
        has_table_privilege('service_role', 'public.e0_fn_items', 'INSERT') AS s`),
    );
    expect(r[0]).toMatchObject({ t: true, f: true, s: true });
  });
});
