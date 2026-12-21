import pg from 'pg';
import type { Db } from '../ports.js';

const DATE = 1082;
const TIMESTAMP = 1114;
const NUMERIC = 1700;
const INT8 = 20;

const custom: Record<number, (s: string) => unknown> = {
  [DATE]: (s) => s,
  [TIMESTAMP]: (s) => s.replace(' ', 'T') + 'Z',
  [NUMERIC]: (s) => Number(s),
  [INT8]: (s) => Number(s),
};

const types = {
  getTypeParser: ((oid: number, format?: string) =>
    custom[oid] ?? pg.types.getTypeParser(oid, format as any)) as typeof pg.types.getTypeParser,
};

function wrapClient(client: pg.PoolClient): Db {
  const db: Db = {
    async query(sql, params) {
      const res = await client.query(sql, params as any[] | undefined);
      return { rows: res.rows };
    },
    transaction: (fn) => fn(db),
  };
  return db;
}

export type PgDb = Db & { close(): Promise<void> };

export function createPgDb(connectionString: string): PgDb {
  const pool = new pg.Pool({ connectionString, options: '-c TimeZone=UTC', types });
  const db: PgDb = {
    async query(sql, params) {
      const res = await pool.query(sql, params as any[] | undefined);
      return { rows: res.rows };
    },
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrapClient(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
  return db;
}
