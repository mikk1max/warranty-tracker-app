import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, stat, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { createServer } from '../../src/server.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type Server = Awaited<ReturnType<typeof createServer>>;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

let dataDir: string;
const servers: Server[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'wt-e005-'));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  for (const s of servers.splice(0)) {
    try {
      await s.stop();
    } catch {
      // already stopped
    }
  }
  vi.restoreAllMocks();
  await rm(dataDir, { recursive: true, force: true });
});

function baseEnv(extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    DATA_DIR: dataDir,
    PORT: '0',
    AUTH_MODE: 'dev',
    FILE_URL_SECRET: 'e005-secret',
    PUBLIC_BASE_URL: 'http://localhost:3000',
    ...extra,
  };
}

async function make(extra: Record<string, string | undefined> = {}): Promise<Server> {
  const s = await createServer(baseEnv(extra));
  servers.push(s);
  return s;
}

async function closeServer(s: Server): Promise<void> {
  const i = servers.indexOf(s);
  if (i >= 0) servers.splice(i, 1);
  await s.stop();
}

describe('createServer (no listening)', () => {
  it('returns app, deps, start and stop', async () => {
    const s = await make();
    expect(s.app).toBeDefined();
    expect(typeof s.start).toBe('function');
    expect(typeof s.stop).toBe('function');
    expect(s.deps).toMatchObject({
      db: expect.anything(),
      clock: expect.anything(),
      sleep: expect.any(Function),
      storage: expect.anything(),
      ocr: expect.anything(),
      push: expect.anything(),
      auth: expect.anything(),
    });
  });

  it('GET /health via inject returns 200 {status:"ok"} without auth', async () => {
    const s = await make();
    const res = await s.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
  });

  it('requires auth on other routes (401 UNAUTHENTICATED)', async () => {
    const s = await make();
    const res = await s.app.inject({ method: 'GET', url: '/__probe' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('applies migrations to a PGlite database stored in <DATA_DIR>/db', async () => {
    const s = await make();
    const { rows } = await s.deps.db.query<{ version: string }>('SELECT version FROM schema_migrations');
    expect(rows.some((r) => r.version.startsWith('0001'))).toBe(true);
    const users = await s.deps.db.query('SELECT COUNT(*) AS n FROM users');
    expect(Number((users.rows[0] as { n: number | string }).n)).toBe(0);
    const errs = await s.deps.db.query('SELECT COUNT(*) AS n FROM error_logs');
    expect(Number((errs.rows[0] as { n: number | string }).n)).toBeGreaterThanOrEqual(0);
    const st = await stat(join(dataDir, 'db'));
    expect(st.isDirectory()).toBe(true);
    expect((await readdir(join(dataDir, 'db'))).length).toBeGreaterThan(0);
  });

  it('keeps data across restarts with the same DATA_DIR and migrations are idempotent', async () => {
    const s1 = await make();
    const before = await s1.deps.db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
    await s1.app.inject({
      method: 'GET',
      url: '/__probe',
      headers: { authorization: 'Bearer dev:persist@example.com' },
    });
    await closeServer(s1);

    const s2 = await make();
    const after = await s2.deps.db.query<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version');
    expect(after.rows.map((r) => r.version)).toEqual(before.rows.map((r) => r.version));
    const { rows } = await s2.deps.db.query<{ n: number | string }>(
      `SELECT COUNT(*) AS n FROM users WHERE auth_id = 'dev:persist@example.com'`,
    );
    expect(Number(rows[0].n)).toBe(1);
  });

  it('uses LocalStorage in <DATA_DIR>/files and serves signed URLs via /files/*', async () => {
    const s = await make({ PUBLIC_BASE_URL: 'http://192.168.1.20:3000' });
    const data = Buffer.from('hello receipt');
    const url = await s.deps.storage.put('receipts/e005.jpg', data, 'image/jpeg');
    expect(url).toBe('local://receipts/e005.jpg');
    expect(existsSync(join(dataDir, 'files'))).toBe(true);
    const onDisk = await readFile(join(dataDir, 'files', 'receipts', 'e005.jpg'));
    expect(onDisk.equals(data)).toBe(true);

    const signed = await s.deps.storage.signedUrl(url, 900);
    expect(signed.startsWith('http://192.168.1.20:3000/files/receipts/e005.jpg?')).toBe(true);
    const u = new URL(signed);
    const ok = await s.app.inject({ method: 'GET', url: u.pathname + u.search });
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['content-type']).toMatch(/^image\/jpeg/);
    expect(ok.rawPayload.equals(data)).toBe(true);

    u.searchParams.set('sig', '0'.repeat(64));
    const bad = await s.app.inject({ method: 'GET', url: u.pathname + u.search });
    expect(bad.statusCode).toBe(403);
    expect(bad.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('PUBLIC_BASE_URL defaults to http://localhost:<PORT>', async () => {
    const s = await make({ PUBLIC_BASE_URL: undefined, PORT: '4567' });
    const url = await s.deps.storage.put('receipts/d.png', Buffer.from('x'), 'image/png');
    const signed = await s.deps.storage.signedUrl(url, 60);
    expect(signed.startsWith('http://localhost:4567/files/receipts/d.png?')).toBe(true);
  });

  it('works without FILE_URL_SECRET (random secret) and signed URLs still verify', async () => {
    const s = await make({ FILE_URL_SECRET: undefined });
    const url = await s.deps.storage.put('receipts/r.png', Buffer.from('y'), 'image/png');
    const u = new URL(await s.deps.storage.signedUrl(url, 900));
    const res = await s.app.inject({ method: 'GET', url: u.pathname + u.search });
    expect(res.statusCode).toBe(200);
  });

  it('rejects an AUTH_MODE other than dev', async () => {
    await expect(createServer(baseEnv({ AUTH_MODE: 'supabase' }))).rejects.toThrow();
  });

  it('wires DevAuth: dev:<email> tokens verify, other tokens are rejected', async () => {
    const s = await make();
    await expect(s.deps.auth.verify('dev:alice@example.com')).resolves.toMatchObject({
      authId: 'dev:alice@example.com',
      email: 'alice@example.com',
    });
    await expect(s.deps.auth.verify('not-a-dev-token')).rejects.toThrow();
  });

  it('wires DevOcr returning non-empty receipt text', async () => {
    const s = await make();
    const text = await s.deps.ocr.recognize(Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg');
    expect(typeof text).toBe('string');
    expect(text.trim().length).toBeGreaterThan(0);
  });

  it('wires ConsolePush returning ok for every message', async () => {
    const s = await make();
    const results = await s.deps.push.send([
      { token: 'ExponentPushToken[a]', title: 'T', body: 'B', data: { product_id: 1 } },
      { token: 'ExponentPushToken[b]', title: 'T', body: 'B', data: { product_id: 2 } },
    ]);
    expect(results).toHaveLength(2);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token: 'ExponentPushToken[a]', status: 'ok' }),
        expect.objectContaining({ token: 'ExponentPushToken[b]', status: 'ok' }),
      ]),
    );
  });

  it('uses a real clock and a real sleep', async () => {
    const s = await make();
    const now = s.deps.clock.now();
    expect(now).toBeInstanceOf(Date);
    expect(Math.abs(now.getTime() - Date.now())).toBeLessThan(5_000);
    expect(s.deps.clock.today()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(s.deps.clock.today()).toBe(s.deps.clock.now().toISOString().slice(0, 10));
    const t0 = Date.now();
    await s.deps.sleep(30);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(20);
  });
});

describe('start() / stop()', () => {
  it('listens on 0.0.0.0 by default with PORT=0 and serves /health over HTTP', async () => {
    const s = await make();
    const address = await s.start();
    expect(typeof address).toBe('string');
    const info = s.app.server.address() as AddressInfo;
    expect(info.address).toBe('0.0.0.0');
    expect(info.port).toBeGreaterThan(0);

    const res = await fetch(`http://127.0.0.1:${info.port}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok' });

    await closeServer(s);
    await expect(fetch(`http://127.0.0.1:${info.port}/health`)).rejects.toThrow();
  });

  it('honours HOST', async () => {
    const s = await make({ HOST: '127.0.0.1' });
    await s.start();
    const info = s.app.server.address() as AddressInfo;
    expect(info.address).toBe('127.0.0.1');
    const res = await fetch(`http://127.0.0.1:${info.port}/health`);
    expect(res.status).toBe(200);
  });
});

describe('dev entrypoint', () => {
  it('src/main.ts exists, uses createServer and is wired to npm run dev', async () => {
    const main = await readFile(join(ROOT, 'src', 'main.ts'), 'utf8');
    expect(main).toMatch(/createServer/);
    expect(main).toMatch(/start\(/);
    const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));
    expect(pkg.scripts.dev).toMatch(/src\/main\.ts/);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('DATABASE_URL', () => {
  it('uses Postgres via pg when DATABASE_URL is set', async () => {
    const s = await make({ DATABASE_URL: process.env.TEST_DATABASE_URL });
    const { rows } = await s.deps.db.query<{ version: string }>('SELECT version FROM schema_migrations');
    expect(rows.some((r) => r.version.startsWith('0001'))).toBe(true);
    expect(existsSync(join(dataDir, 'db'))).toBe(false);
    const res = await s.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });
});
