import type { Clock, Db, Sleep } from '../ports.js';
import { createPgliteDb } from '../db/pglite.js';
import { createPgDb } from '../db/pg.js';
import { runMigrations } from '../db/migrate.js';

export class FakeClock implements Clock {
  private current: Date;

  constructor(iso: string) {
    this.current = new Date(iso);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  today(): string {
    return this.current.toISOString().slice(0, 10);
  }

  set(iso: string): void {
    this.current = new Date(iso);
  }

  advanceDays(n: number): void {
    this.current = new Date(this.current.getTime() + n * 86_400_000);
  }
}

type SleepHandler = (ms: number) => void | Promise<void>;

export interface FakeSleep {
  (ms: number): Promise<void>;
  calls: number[];
  onCall(fn: SleepHandler): void;
}

export const FakeSleep = function FakeSleep(this: unknown): FakeSleep {
  let handler: SleepHandler | undefined;
  const fake = (async (ms: number) => {
    fake.calls.push(ms);
    if (handler) await handler(ms);
  }) as FakeSleep;
  fake.calls = [];
  fake.onCall = (fn) => {
    handler = fn;
  };
  return fake;
} as unknown as { new (): FakeSleep };

export async function createTestDb(opts: { until?: string } = {}): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  const db = url ? createPgDb(url) : await createPgliteDb();
  if (url) {
    await db.query(`DROP SCHEMA public CASCADE`);
    await db.query(`CREATE SCHEMA public`);
  }
  await runMigrations(db, opts);
  return db;
}
