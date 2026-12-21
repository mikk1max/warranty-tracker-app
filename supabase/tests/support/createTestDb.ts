import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

const SUPABASE_MOCK_SQL = `
CREATE SCHEMA IF NOT EXISTS auth;
CREATE TABLE auth.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub', '')::uuid
$$;

CREATE ROLE anon NOLOGIN NOINHERIT;
CREATE ROLE authenticated NOLOGIN NOINHERIT;
CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS;

GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT SELECT ON auth.users TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
`;

export type QueryResult = { rows: any[]; fields?: unknown[]; affectedRows?: number };

export interface UserDb {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
  rpc(name: string, args?: Record<string, unknown>): Promise<any>;
}

export interface MigrateOpts {
  until?: string;
}

export interface TestDb {
  query(sql: string, params?: unknown[]): Promise<QueryResult>;
  asUser(userId: string): UserDb;
  asAnon(): UserDb;
  asService(): UserDb;
  createUser(email?: string): Promise<string>;
  migrate(opts?: MigrateOpts): Promise<string[]>;
  close(): Promise<void>;
}

function migrationFiles(): { version: string; file: string }[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{14}_.+\.sql$/.test(f))
    .sort()
    .map((file) => ({ version: file.slice(0, 14), file }));
}

function serialize(value: unknown): unknown {
  return value !== null && typeof value === 'object' && !(value instanceof Date) && !(value instanceof Uint8Array)
    ? JSON.stringify(value)
    : value;
}

export async function createTestDb(opts: { until?: string } = {}): Promise<TestDb> {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(SUPABASE_MOCK_SQL);

  const applied = new Set<string>();

  const scoped = (role: 'anon' | 'authenticated' | 'service_role', claims: Record<string, unknown>): UserDb => {
    const query = async (sql: string, params?: unknown[]): Promise<QueryResult> =>
      pg.transaction(async (tx) => {
        await tx.query(`SET LOCAL ROLE ${role}`);
        await tx.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify(claims)]);
        return (await tx.query(sql, params)) as QueryResult;
      });
    return {
      query,
      async rpc(name, args = {}) {
        if (!/^[a-z_][a-z0-9_]*$/i.test(name)) throw new Error(`Invalid function name: ${name}`);
        const keys = Object.keys(args);
        const named = keys.map((k, i) => `${k} => $${i + 1}`).join(', ');
        const res = await query(
          `SELECT public.${name}(${named}) AS result`,
          keys.map((k) => serialize(args[k])),
        );
        return res.rows[0]?.result;
      },
    };
  };

  const db: TestDb = {
    query: (sql, params) => pg.query(sql, params) as Promise<QueryResult>,
    asUser: (userId) => scoped('authenticated', { sub: userId, role: 'authenticated' }),
    asAnon: () => scoped('anon', { role: 'anon' }),
    asService: () => scoped('service_role', { role: 'service_role' }),
    async createUser(email) {
      const res = await pg.query<{ id: string }>(`INSERT INTO auth.users (email) VALUES ($1) RETURNING id::text AS id`, [
        email ?? null,
      ]);
      return res.rows[0].id;
    },
    async migrate(o = {}) {
      const done: string[] = [];
      for (const { version, file } of migrationFiles()) {
        if (o.until && version > o.until) break;
        if (applied.has(version)) continue;
        await pg.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
        applied.add(version);
        done.push(version);
      }
      return done;
    },
    async close() {
      await pg.close();
    },
  };

  await db.migrate(opts);
  return db;
}
