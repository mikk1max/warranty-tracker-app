import { describe, it, expect, vi, afterEach } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Db } from '../../src/ports.js';
import { createTestDb } from '../../src/testing/index.js';
import { runMigrations } from '../../src/db/migrate.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const migrationsDir = fileURLToPath(new URL('../../migrations/', import.meta.url));
const migrationFiles = () => readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();

const opened: Db[] = [];
async function newDb(opts?: { until?: string }): Promise<Db> {
  const db = await createTestDb(opts);
  opened.push(db);
  return db;
}

afterEach(async () => {
  for (const db of opened.splice(0)) {
    const close = (db as unknown as { close?: () => Promise<void> }).close;
    if (typeof close === 'function') await close.call(db);
  }
});

async function tableExists(db: Db, name: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`,
    [name],
  );
  return rows.length === 1;
}

async function versions(db: Db): Promise<string[]> {
  const { rows } = await db.query<{ version: string }>(`SELECT version FROM schema_migrations ORDER BY version`);
  return rows.map((r) => r.version);
}

async function dropFoundation(db: Db) {
  await db.query(`DROP TABLE IF EXISTS error_logs`);
  await db.query(`DROP TABLE IF EXISTS users`);
  await db.query(`DROP TABLE IF EXISTS schema_migrations`);
}

describe('migration files', () => {
  it('0001_foundation.sql exists and files use 4-digit prefixes', () => {
    const files = migrationFiles();
    expect(files).toContain('0001_foundation.sql');
    for (const f of files) expect(f).toMatch(/^\d{4}_[a-z0-9_]+\.sql$/);
  });

  it('files are plain SQL without transaction control or extensions', () => {
    for (const f of migrationFiles()) {
      const sql = readFileSync(migrationsDir + f, 'utf8');
      expect(sql, f).not.toMatch(/^\s*(BEGIN|START\s+TRANSACTION)\s*(TRANSACTION|WORK)?\s*;/im);
      expect(sql, f).not.toMatch(/^\s*COMMIT\s*(TRANSACTION|WORK)?\s*;/im);
      expect(sql, f).not.toMatch(/CREATE\s+EXTENSION/i);
    }
  });

  it('every table created by a migration enables row level security', () => {
    for (const f of migrationFiles()) {
      const sql = readFileSync(migrationsDir + f, 'utf8');
      const tables = [...sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?(\w+)"?/gi)].map((m) =>
        m[1].toLowerCase(),
      );
      for (const t of tables) {
        expect(sql, `${f}: ${t}`).toMatch(
          new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?"?${t}"?\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i'),
        );
      }
    }
  });

  it('0001_foundation creates only users and error_logs', () => {
    const sql = readFileSync(migrationsDir + '0001_foundation.sql', 'utf8');
    const tables = [...sql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?"?(\w+)"?/gi)]
      .map((m) => m[1].toLowerCase())
      .sort();
    expect(tables).toEqual(['error_logs', 'users']);
  });
});

describe('runMigrations', () => {
  it('applies 0001 on an empty schema, records it and is idempotent', async () => {
    const db = await newDb({ until: '0001' });
    await dropFoundation(db);

    const applied = await runMigrations(db, { until: '0001' });
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatch(/^0001_foundation/);

    const v = await versions(db);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^0001/);
    expect(await tableExists(db, 'users')).toBe(true);
    expect(await tableExists(db, 'error_logs')).toBe(true);

    expect(await runMigrations(db, { until: '0001' })).toEqual([]);
    expect(await versions(db)).toEqual(v);
  });

  it('createTestDb({until}) stops at the given prefix and the rest applies later in order', async () => {
    const db = await newDb({ until: '0001' });
    const v = await versions(db);
    expect(v).toHaveLength(1);
    expect(v[0]).toMatch(/^0001/);
    if (migrationFiles().some((f) => f.startsWith('0002'))) {
      expect(await tableExists(db, 'products')).toBe(false);
    }

    const rest = await runMigrations(db);
    const expectedRest = migrationFiles().filter((f) => !f.startsWith('0001'));
    expect(rest).toHaveLength(expectedRest.length);
    rest.forEach((name, i) => expect(name.startsWith(expectedRest[i].slice(0, 4))).toBe(true));
    expect(await versions(db)).toHaveLength(migrationFiles().length);
    expect(await runMigrations(db)).toEqual([]);
  });

  it('createTestDb() applies all migrations', async () => {
    const db = await newDb();
    const v = await versions(db);
    const files = migrationFiles();
    expect(v).toHaveLength(files.length);
    v.forEach((ver, i) => expect(ver.slice(0, 4)).toBe(files[i].slice(0, 4)));
    expect(await runMigrations(db)).toEqual([]);
  });

  it('schema_migrations has version and applied_at', async () => {
    const db = await newDb({ until: '0001' });
    const { rows } = await db.query(`SELECT version, applied_at FROM schema_migrations`);
    expect(rows).toHaveLength(1);
    expect(typeof rows[0].version).toBe('string');
    expect(rows[0].applied_at).not.toBeNull();
  });

  it('enables RLS on users, error_logs and schema_migrations', async () => {
    const db = await newDb({ until: '0001' });
    const { rows } = await db.query<{ relname: string; relrowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname IN ('users', 'error_logs', 'schema_migrations')`,
    );
    expect(rows).toHaveLength(3);
    for (const r of rows) expect(r.relrowsecurity, r.relname).toBe(true);
  });

  it('every public table has RLS after all migrations', async () => {
    const db = await newDb();
    const { rows } = await db.query<{ relname: string; relrowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const r of rows) expect(r.relrowsecurity, r.relname).toBe(true);
  });
});

describe('0001_foundation schema', () => {
  it('users has the columns from specs and unique auth_id and email', async () => {
    const db = await newDb({ until: '0001' });
    const { rows } = await db.query(
      `INSERT INTO users (auth_id, email) VALUES ('dev:u@example.com', 'u@example.com') RETURNING user_id, auth_id, email, created_at`,
    );
    expect(rows[0]).toMatchObject({ auth_id: 'dev:u@example.com', email: 'u@example.com' });
    expect(rows[0].user_id).toEqual(expect.any(Number));
    expect(rows[0].created_at).toEqual(expect.any(String));

    await expect(
      db.query(`INSERT INTO users (auth_id, email) VALUES ('dev:u@example.com', 'other@example.com')`),
    ).rejects.toThrow();
    await expect(
      db.query(`INSERT INTO users (auth_id, email) VALUES ('dev:other@example.com', 'u@example.com')`),
    ).rejects.toThrow();
    await expect(db.query(`INSERT INTO users (email) VALUES ('noauth@example.com')`)).rejects.toThrow();
    await expect(db.query(`INSERT INTO users (auth_id) VALUES ('dev:noemail')`)).rejects.toThrow();
  });

  it('users supports ON CONFLICT (auth_id) DO NOTHING', async () => {
    const db = await newDb({ until: '0001' });
    const sql = `INSERT INTO users (auth_id, email) VALUES ($1, $2) ON CONFLICT (auth_id) DO NOTHING`;
    await db.query(sql, ['dev:c@example.com', 'c@example.com']);
    await db.query(sql, ['dev:c@example.com', 'c@example.com']);
    const { rows } = await db.query(`SELECT count(*)::int AS n FROM users`);
    expect(rows[0].n).toBe(1);
  });

  it('error_logs stores flow, code, message, JSONB context and timestamp', async () => {
    const db = await newDb({ until: '0001' });
    const { rows: u } = await db.query(
      `INSERT INTO users (auth_id, email) VALUES ('dev:e@example.com', 'e@example.com') RETURNING user_id`,
    );
    const { rows } = await db.query(
      `INSERT INTO error_logs (user_id, flow, error_code, message, context) VALUES ($1, $2, $3, $4, $5::jsonb)
       RETURNING error_id, user_id, flow, error_code, message, context, created_at`,
      [u[0].user_id, 'FLOW_1', 'TRANSACTION_FAILED', 'm', JSON.stringify({ request_id: 'req-1', product_id: 7 })],
    );
    expect(rows[0]).toMatchObject({
      user_id: u[0].user_id,
      flow: 'FLOW_1',
      error_code: 'TRANSACTION_FAILED',
      context: { request_id: 'req-1', product_id: 7 },
    });
    expect(rows[0].error_id).toEqual(expect.any(Number));
    expect(rows[0].created_at).toEqual(expect.any(String));

    await db.query(`INSERT INTO error_logs (flow, error_code) VALUES ('SYSTEM', 'INTERNAL_ERROR')`);
    await expect(db.query(`INSERT INTO error_logs (error_code) VALUES ('X')`)).rejects.toThrow();
    await expect(db.query(`INSERT INTO error_logs (flow) VALUES ('SYSTEM')`)).rejects.toThrow();
  });

  it('deleting a user keeps error logs with user_id set to NULL', async () => {
    const db = await newDb({ until: '0001' });
    const { rows: u } = await db.query(
      `INSERT INTO users (auth_id, email) VALUES ('dev:d@example.com', 'd@example.com') RETURNING user_id`,
    );
    await db.query(`INSERT INTO error_logs (user_id, flow, error_code) VALUES ($1, 'FLOW_3', 'PRODUCT_NOT_FOUND')`, [
      u[0].user_id,
    ]);
    await db.query(`DELETE FROM users WHERE user_id = $1`, [u[0].user_id]);
    const { rows } = await db.query(`SELECT user_id, error_code FROM error_logs`);
    expect(rows).toEqual([expect.objectContaining({ user_id: null, error_code: 'PRODUCT_NOT_FOUND' })]);
  });

  it('error_logs.user_id must reference an existing user', async () => {
    const db = await newDb({ until: '0001' });
    await expect(
      db.query(`INSERT INTO error_logs (user_id, flow, error_code) VALUES (999999, 'SYSTEM', 'X')`),
    ).rejects.toThrow();
  });
});
