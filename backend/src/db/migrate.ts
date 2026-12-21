import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Db } from '../ports.js';

const migrationsDir = fileURLToPath(new URL('../../migrations/', import.meta.url));

export async function runMigrations(db: Db, opts: { until?: string } = {}): Promise<string[]> {
  await db.query(
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       version TEXT PRIMARY KEY,
       applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
     )`,
  );
  await db.query(`ALTER TABLE schema_migrations ENABLE ROW LEVEL SECURITY`);

  const files = (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort();
  const { rows } = await db.query<{ version: string }>(`SELECT version FROM schema_migrations`);
  const done = new Set(rows.map((r) => r.version));
  const applied: string[] = [];

  for (const file of files) {
    if (opts.until !== undefined && file.slice(0, 4) > opts.until) break;
    const version = file.replace(/\.sql$/, '');
    if (done.has(version)) continue;
    const sql = await readFile(migrationsDir + file, 'utf8');
    await db.transaction(async (tx) => {
      await tx.query(sql);
      await tx.query(`INSERT INTO schema_migrations (version) VALUES ($1)`, [version]);
    });
    applied.push(version);
  }
  return applied;
}
