import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Db } from '../../src/ports.js';
import { createTestDb } from '../../src/testing/index.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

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

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

describe('Db adapter type parsing (createTestDb)', () => {
  it('returns DATE as YYYY-MM-DD string, including leap day and year end', async () => {
    const db = await newDb();
    const { rows } = await db.query(
      `SELECT DATE '2024-02-29' AS leap, $1::date AS param, DATE '2026-12-31' AS ye, DATE '2026-01-01' AS ys, NULL::date AS none`,
      ['2028-02-29'],
    );
    expect(rows[0]).toMatchObject({
      leap: '2024-02-29',
      param: '2028-02-29',
      ye: '2026-12-31',
      ys: '2026-01-01',
      none: null,
    });
    expect(typeof rows[0].leap).toBe('string');
  });

  it('returns TIMESTAMP as ISO 8601 UTC string with Z', async () => {
    const db = await newDb();
    const { rows } = await db.query(
      `SELECT TIMESTAMP '2026-06-15 10:00:00' AS ts, TIMESTAMP '2026-12-31 23:59:59.5' AS late, NULL::timestamp AS none`,
    );
    expect(typeof rows[0].ts).toBe('string');
    expect(rows[0].ts).toMatch(ISO_UTC);
    expect(new Date(rows[0].ts).toISOString()).toBe('2026-06-15T10:00:00.000Z');
    expect(rows[0].late).toMatch(ISO_UTC);
    expect(new Date(rows[0].late).toISOString()).toBe('2026-12-31T23:59:59.500Z');
    expect(rows[0].none).toBeNull();
  });

  it('session works in UTC', async () => {
    const db = await newDb();
    const { rows } = await db.query(
      `SELECT (TIMESTAMPTZ '2026-06-15 12:00:00+02')::timestamp AS t, (TIMESTAMPTZ '2026-06-15 23:30:00-03')::date AS d`,
    );
    expect(new Date(rows[0].t).toISOString()).toBe('2026-06-15T10:00:00.000Z');
    expect(rows[0].d).toBe('2026-06-16');
  });

  it('returns NUMERIC as number', async () => {
    const db = await newDb();
    const { rows } = await db.query(
      `SELECT 12.50::numeric(10,2) AS a, 9999999.99::numeric(10,2) AS max, 0::numeric(10,2) AS zero, NULL::numeric AS none`,
    );
    expect(rows[0]).toMatchObject({ a: 12.5, max: 9999999.99, zero: 0, none: null });
    expect(typeof rows[0].a).toBe('number');
  });

  it('returns JSONB as object', async () => {
    const db = await newDb();
    const { rows } = await db.query(`SELECT $1::jsonb AS j`, [JSON.stringify({ request_id: 'r1', ids: [1, 2] })]);
    expect(rows[0].j).toEqual({ request_id: 'r1', ids: [1, 2] });
  });

  it('INT columns come back as numbers and default created_at as ISO UTC string', async () => {
    const db = await newDb();
    const { rows } = await db.query(
      `INSERT INTO users (auth_id, email) VALUES ($1, $2) RETURNING user_id, created_at`,
      ['dev:a@example.com', 'a@example.com'],
    );
    expect(typeof rows[0].user_id).toBe('number');
    expect(typeof rows[0].created_at).toBe('string');
    expect(rows[0].created_at).toMatch(ISO_UTC);
  });
});

describe('Db transactions', () => {
  it('commits and returns the callback value', async () => {
    const db = await newDb();
    const result = await db.transaction(async (tx) => {
      await tx.query(`INSERT INTO users (auth_id, email) VALUES ('dev:t@example.com', 't@example.com')`);
      return 42;
    });
    expect(result).toBe(42);
    const { rows } = await db.query(`SELECT email FROM users WHERE auth_id = $1`, ['dev:t@example.com']);
    expect(rows).toEqual([expect.objectContaining({ email: 't@example.com' })]);
  });

  it('rolls back and rethrows when the callback throws', async () => {
    const db = await newDb();
    const boom = new Error('boom');
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`INSERT INTO users (auth_id, email) VALUES ('dev:r@example.com', 'r@example.com')`);
        throw boom;
      }),
    ).rejects.toBe(boom);
    const { rows } = await db.query(`SELECT * FROM users WHERE auth_id = 'dev:r@example.com'`);
    expect(rows).toHaveLength(0);
  });

  it('rolls back when a statement fails inside the transaction', async () => {
    const db = await newDb();
    await db.query(`INSERT INTO users (auth_id, email) VALUES ('dev:x@example.com', 'x@example.com')`);
    await expect(
      db.transaction(async (tx) => {
        await tx.query(`INSERT INTO users (auth_id, email) VALUES ('dev:y@example.com', 'y@example.com')`);
        await tx.query(`INSERT INTO users (auth_id, email) VALUES ('dev:x@example.com', 'other@example.com')`);
      }),
    ).rejects.toThrow();
    const { rows } = await db.query(`SELECT auth_id FROM users ORDER BY auth_id`);
    expect(rows.map((r) => r.auth_id)).toEqual(['dev:x@example.com']);
    // db is still usable after a failed transaction
    await db.query(`INSERT INTO users (auth_id, email) VALUES ('dev:z@example.com', 'z@example.com')`);
  });

  it('nested transaction on tx uses the same transaction', async () => {
    const db = await newDb();
    await expect(
      db.transaction(async (tx) => {
        const inner = await tx.transaction(async (tx2) => {
          await tx2.query(`INSERT INTO users (auth_id, email) VALUES ('dev:n@example.com', 'n@example.com')`);
          return 'inner';
        });
        expect(inner).toBe('inner');
        const seen = await tx.query(`SELECT 1 FROM users WHERE auth_id = 'dev:n@example.com'`);
        expect(seen.rows).toHaveLength(1);
        throw new Error('outer fails');
      }),
    ).rejects.toThrow('outer fails');
    const { rows } = await db.query(`SELECT 1 FROM users WHERE auth_id = 'dev:n@example.com'`);
    expect(rows).toHaveLength(0);
  });
});

describe('createTestDb isolation', () => {
  it.skipIf(!!process.env.TEST_DATABASE_URL)('each in-memory database is independent', async () => {
    const a = await newDb();
    const b = await newDb();
    await a.query(`INSERT INTO users (auth_id, email) VALUES ('dev:i@example.com', 'i@example.com')`);
    const inA = await a.query(`SELECT 1 FROM users`);
    const inB = await b.query(`SELECT 1 FROM users`);
    expect(inA.rows).toHaveLength(1);
    expect(inB.rows).toHaveLength(0);
  });
});
