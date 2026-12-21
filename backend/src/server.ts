import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp } from './app.js';
import { DevAuth } from './auth/dev.js';
import { createPgDb } from './db/pg.js';
import { runMigrations } from './db/migrate.js';
import { createPgliteDb } from './db/pglite.js';
import { DevOcr } from './ocr/dev.js';
import type { Clock, Deps } from './ports.js';
import { ConsolePush } from './push/console.js';
import { LocalStorage, registerFileRoute } from './storage/local.js';

export type Server = {
  app: FastifyInstance;
  deps: Deps;
  start(): Promise<string>;
  stop(): Promise<void>;
};

const realClock: Clock = {
  now: () => new Date(),
  today: () => new Date().toISOString().slice(0, 10),
};

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function createServer(
  env: Record<string, string | undefined> = process.env,
): Promise<Server> {
  const authMode = env.AUTH_MODE ?? 'dev';
  if (authMode !== 'dev') throw new Error(`Unsupported AUTH_MODE: ${authMode}`);

  const portText = env.PORT ?? '3000';
  const port = Number(portText);
  const host = env.HOST || '0.0.0.0';
  const dataDir = env.DATA_DIR || '.data';
  const publicBaseUrl = env.PUBLIC_BASE_URL || `http://localhost:${portText}`;

  let secret = env.FILE_URL_SECRET;
  if (!secret) {
    secret = randomBytes(32).toString('hex');
    console.warn('FILE_URL_SECRET not set: using a random secret, signed URLs reset on restart');
  }

  mkdirSync(dataDir, { recursive: true });

  const db = env.DATABASE_URL
    ? createPgDb(env.DATABASE_URL)
    : await createPgliteDb(join(dataDir, 'db'));
  try {
    await runMigrations(db);
  } catch (err) {
    await db.close();
    throw err;
  }

  const storage = new LocalStorage({
    dir: join(dataDir, 'files'),
    secret,
    clock: realClock,
    publicBaseUrl,
  });
  const deps: Deps = {
    db,
    clock: realClock,
    sleep: realSleep,
    storage,
    ocr: new DevOcr(),
    push: new ConsolePush(),
    auth: new DevAuth(),
  };

  const app = buildApp(deps);
  registerFileRoute(app, storage);

  let closed = false;
  return {
    app,
    deps,
    async start() {
      return app.listen({ port, host });
    },
    async stop() {
      if (closed) return;
      closed = true;
      await app.close();
      await db.close();
    },
  };
}
