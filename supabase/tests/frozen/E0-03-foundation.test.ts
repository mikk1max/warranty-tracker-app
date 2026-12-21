import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type LogRow = {
  error_id: number;
  user_id: string | null;
  flow: string;
  error_code: string;
  message: string | null;
  context: unknown;
};

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');
const SIGNATURE = 'public.log_error(text,text,text,jsonb)';

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

async function logsByCode(db: Db, code: string): Promise<LogRow[]> {
  return rows<LogRow>(
    await db.query(
      `SELECT error_id::int AS error_id, user_id::text AS user_id, flow, error_code, message, context
         FROM public.error_logs WHERE error_code = $1 ORDER BY error_id`,
      [code],
    ),
  );
}

async function countAll(db: Db): Promise<number> {
  return rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;
}

async function tableExists(db: Db, name: string): Promise<boolean> {
  return rows<{ t: string | null }>(await db.query(`SELECT to_regclass($1)::text AS t`, [name]))[0].t !== null;
}

describe('E0-03 migration ordering', () => {
  it('until 20260701000000 has no error_logs; migrate() applies 20260701000001 and creates it', async () => {
    const db = await createTestDb({ until: '20260701000000' });
    try {
      expect(await tableExists(db, 'public.error_logs')).toBe(false);
      const applied = await db.migrate({ until: '20260701000001' });
      expect(applied).toEqual(['20260701000001']);
      expect(await tableExists(db, 'public.error_logs')).toBe(true);
      const again = await db.migrate({ until: '20260701000001' });
      expect(again).toEqual([]);
    } finally {
      await db.close();
    }
  }, 60_000);

  it('full migrate() from 20260701000000 includes 20260701000001', async () => {
    const db = await createTestDb({ until: '20260701000000' });
    try {
      const applied = await db.migrate();
      expect(applied[0]).toBe('20260701000001');
    } finally {
      await db.close();
    }
  }, 60_000);
});

describe('E0-03 foundation migration file', () => {
  const file = readdirSync(MIGRATIONS_DIR).find((f) => /^20260701000001_.+\.sql$/.test(f));

  it('exists with the 20260701000001 prefix', () => {
    expect(file).toBeDefined();
  });

  it('has no transaction control and creates no auth/storage/cron schemas', () => {
    const raw = readFileSync(join(MIGRATIONS_DIR, file as string), 'utf8');
    const sql = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
    expect(sql).not.toMatch(/^\s*BEGIN\s*(TRANSACTION|WORK)?\s*;/im);
    expect(sql).not.toMatch(/\bSTART\s+TRANSACTION\b/i);
    expect(sql).not.toMatch(/^\s*(COMMIT|ROLLBACK|END\s+TRANSACTION)\b\s*;?/im);
    expect(sql).not.toMatch(/\bCREATE\s+SCHEMA\b[^;]*\b(auth|storage|cron|net|vault)\b/i);
    expect(sql).not.toMatch(/\bCREATE\s+(TABLE|OR\s+REPLACE\s+FUNCTION|FUNCTION)\s+(IF\s+NOT\s+EXISTS\s+)?"?(auth|storage|cron)"?\./i);
  });
});

describe('E0-03 error_logs and log_error', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeAll(async () => {
    db = await createTestDb({ until: '20260701000001' });
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('error_logs has the expected columns', async () => {
    const cols = rows<{ column_name: string; data_type: string; is_nullable: string; is_identity: string }>(
      await db.query(
        `SELECT column_name, data_type, is_nullable, is_identity
           FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'error_logs'`,
      ),
    );
    const col = (n: string) => cols.find((c) => c.column_name === n);
    expect(col('error_id')).toMatchObject({ data_type: 'bigint', is_identity: 'YES' });
    expect(col('user_id')).toMatchObject({ data_type: 'uuid', is_nullable: 'YES' });
    expect(col('flow')).toBeDefined();
    expect(col('error_code')).toBeDefined();
    expect(col('message')).toBeDefined();
    expect(col('context')).toMatchObject({ data_type: 'jsonb' });
    expect(col('created_at')).toMatchObject({ data_type: 'timestamp with time zone' });
  });

  it('error_logs has RLS enabled', async () => {
    const r = rows<{ rls: boolean }>(
      await db.query(`SELECT relrowsecurity AS rls FROM pg_class WHERE oid = 'public.error_logs'::regclass`),
    );
    expect(r[0].rls).toBe(true);
  });

  it('log_error is SECURITY DEFINER with empty search_path', async () => {
    const r = rows<{ secdef: boolean; config: string[] | null }>(
      await db.query(`SELECT prosecdef AS secdef, proconfig AS config FROM pg_proc WHERE oid = $1::regprocedure`, [
        SIGNATURE,
      ]),
    );
    expect(r).toHaveLength(1);
    expect(r[0].secdef).toBe(true);
    expect((r[0].config ?? []).some((c) => /^search_path=(""|)$/.test(c))).toBe(true);
  });

  it('EXECUTE granted to authenticated and service_role only (not anon)', async () => {
    const r = rows<{ anon: boolean; auth: boolean; svc: boolean }>(
      await db.query(
        `SELECT has_function_privilege('anon', $1, 'EXECUTE') AS anon,
                has_function_privilege('authenticated', $1, 'EXECUTE') AS auth,
                has_function_privilege('service_role', $1, 'EXECUTE') AS svc`,
        [SIGNATURE],
      ),
    );
    expect(r[0]).toMatchObject({ anon: false, auth: true, svc: true });
  });

  it('as user: writes a row with the caller uid', async () => {
    const res = await db.asUser(userA).rpc('log_error', {
      p_flow: 'FLOW_1',
      p_error_code: 'T_USER_A',
      p_message: 'hello',
      p_context: { step: 'upload', n: 1 },
    });
    expect(res).toMatchObject({ ok: true });
    const logs = await logsByCode(db, 'T_USER_A');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ user_id: userA, flow: 'FLOW_1', message: 'hello' });
    expect(logs[0].context).toMatchObject({ step: 'upload', n: 1 });
    const ts = rows<{ ok: boolean }>(
      await db.query(`SELECT created_at IS NOT NULL AS ok FROM public.error_logs WHERE error_id = $1`, [
        logs[0].error_id,
      ]),
    );
    expect(ts[0].ok).toBe(true);
  });

  it('as user: message and context default to null', async () => {
    const res = await db.asUser(userB).rpc('log_error', { p_flow: 'SYSTEM', p_error_code: 'T_DEFAULTS' });
    expect(res).toMatchObject({ ok: true });
    const logs = await logsByCode(db, 'T_DEFAULTS');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ user_id: userB, flow: 'SYSTEM', message: null, context: null });
  });

  it('as service role: user_id is null', async () => {
    const res = await db.asService().rpc('log_error', { p_flow: 'FLOW_4', p_error_code: 'T_SERVICE' });
    expect(res).toMatchObject({ ok: true });
    const logs = await logsByCode(db, 'T_SERVICE');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ user_id: null, flow: 'FLOW_4' });
  });

  it('as anon: permission error and no row', async () => {
    const before = await countAll(db);
    await expect(db.asAnon().rpc('log_error', { p_flow: 'FLOW_1', p_error_code: 'T_ANON' })).rejects.toThrow();
    expect(await countAll(db)).toBe(before);
  });

  it('authenticated cannot read error_logs (own or others)', async () => {
    await db.asUser(userA).rpc('log_error', { p_flow: 'FLOW_1', p_error_code: 'T_READ' });
    expect((await logsByCode(db, 'T_READ')).length).toBe(1);
    let visible: unknown[] = [];
    try {
      visible = rows(await db.asUser(userA).query(`SELECT * FROM public.error_logs`));
    } catch {
      visible = [];
    }
    expect(visible).toHaveLength(0);
  });

  it('anon cannot read error_logs', async () => {
    let visible: unknown[] = [];
    try {
      visible = rows(await db.asAnon().query(`SELECT * FROM public.error_logs`));
    } catch {
      visible = [];
    }
    expect(visible).toHaveLength(0);
  });

  it('authenticated cannot insert into error_logs directly', async () => {
    const before = await countAll(db);
    try {
      await db
        .asUser(userA)
        .query(`INSERT INTO public.error_logs (user_id, flow, error_code) VALUES ($1, 'FLOW_1', 'T_DIRECT')`, [userB]);
    } catch {
      // expected
    }
    expect(await countAll(db)).toBe(before);
  });

  const invalid: [string, Record<string, unknown>][] = [
    ['empty flow', { p_flow: '', p_error_code: 'T_INVALID' }],
    ['null flow', { p_flow: null, p_error_code: 'T_INVALID' }],
    ['flow of 51 chars', { p_flow: 'F'.repeat(51), p_error_code: 'T_INVALID' }],
    ['empty error_code', { p_flow: 'FLOW_1', p_error_code: '' }],
    ['null error_code', { p_flow: 'FLOW_1', p_error_code: null }],
    ['error_code of 51 chars', { p_flow: 'FLOW_1', p_error_code: 'E'.repeat(51) }],
  ];

  for (const [name, args] of invalid) {
    it(`${name} -> VALIDATION_ERROR without a row`, async () => {
      const before = await countAll(db);
      const res = await db.asUser(userA).rpc('log_error', args);
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(await countAll(db)).toBe(before);
    });
  }

  it('flow and error_code of exactly 50 chars are accepted', async () => {
    const code = 'C'.repeat(50);
    const res = await db.asUser(userA).rpc('log_error', { p_flow: 'F'.repeat(50), p_error_code: code });
    expect(res).toMatchObject({ ok: true });
    const logs = await logsByCode(db, code);
    expect(logs).toHaveLength(1);
    expect(logs[0].flow).toBe('F'.repeat(50));
  });

  it('message is truncated to 1000 chars', async () => {
    const long = 'abcdefghij'.repeat(150);
    const res = await db
      .asUser(userA)
      .rpc('log_error', { p_flow: 'SYSTEM', p_error_code: 'T_LONG_MSG', p_message: long });
    expect(res).toMatchObject({ ok: true });
    const logs = await logsByCode(db, 'T_LONG_MSG');
    expect(logs).toHaveLength(1);
    expect(logs[0].message).toBe(long.slice(0, 1000));
  });

  it('message of exactly 1000 chars is stored intact', async () => {
    const msg = 'x'.repeat(1000);
    await db.asUser(userA).rpc('log_error', { p_flow: 'SYSTEM', p_error_code: 'T_MSG_1000', p_message: msg });
    const logs = await logsByCode(db, 'T_MSG_1000');
    expect(logs[0].message).toBe(msg);
  });

  it('context larger than 4096 chars is stored as null', async () => {
    const res = await db.asUser(userA).rpc('log_error', {
      p_flow: 'SYSTEM',
      p_error_code: 'T_BIG_CTX',
      p_message: 'm',
      p_context: { blob: 'z'.repeat(5000) },
    });
    expect(res).toMatchObject({ ok: true });
    const logs = await logsByCode(db, 'T_BIG_CTX');
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ context: null, message: 'm', user_id: userA });
  });

  it('deleting the user sets error_logs.user_id to null', async () => {
    const tmp = await db.createUser('tmp@example.com');
    await db.asUser(tmp).rpc('log_error', { p_flow: 'SYSTEM', p_error_code: 'T_FK' });
    expect((await logsByCode(db, 'T_FK'))[0].user_id).toBe(tmp);
    await db.query(`DELETE FROM auth.users WHERE id = $1`, [tmp]);
    const logs = await logsByCode(db, 'T_FK');
    expect(logs).toHaveLength(1);
    expect(logs[0].user_id).toBeNull();
  });
});
