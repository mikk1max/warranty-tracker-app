import { PGlite, types } from '@electric-sql/pglite';
import type { Db } from '../ports.js';

export const toIsoUtc = (s: string): string => s.replace(' ', 'T') + 'Z';

const parsers = {
  [types.DATE]: (s: string) => s,
  [types.TIMESTAMP]: toIsoUtc,
  [types.NUMERIC]: (s: string) => Number(s),
  [types.INT8]: (s: string) => Number(s),
};

type Queryable = Pick<PGlite, 'query' | 'exec'>;

function wrap(q: Queryable, nested: boolean, run?: <T>(fn: (tx: Db) => Promise<T>) => Promise<T>): Db {
  const db: Db = {
    async query(sql, params) {
      if (params === undefined) {
        const results = await q.exec(sql, { parsers });
        return { rows: (results[results.length - 1]?.rows ?? []) as any[] };
      }
      const res = await q.query(sql, params as any[], { parsers });
      return { rows: res.rows as any[] };
    },
    transaction(fn) {
      if (nested) return fn(db);
      return run!(fn);
    },
  };
  return db;
}

export type PgliteDb = Db & { close(): Promise<void>; dump(): Promise<File | Blob> };

export async function createPgliteDb(dataDir?: string, loadDataDir?: File | Blob): Promise<PgliteDb> {
  const pg = new PGlite({ dataDir, parsers, loadDataDir });
  await pg.waitReady;
  await pg.exec(`SET TIME ZONE 'UTC'`);
  const db = wrap(pg, false, (fn) =>
    pg.transaction(async (t) => {
      await t.exec(`SET LOCAL TIME ZONE 'UTC'`);
      return fn(wrap(t, true));
    }),
  );
  return Object.assign(db, { close: () => pg.close(), dump: () => pg.dumpDataDir() });
}
