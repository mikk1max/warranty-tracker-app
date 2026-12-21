import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AuthVerifier, Deps } from '../../src/ports.js';
import { buildApp } from '../../src/app.js';
import {
  createTestApp,
  createTestDb,
  DevAuth,
  FakeClock,
  FakeOcr,
  FakePush,
  FakeSleep,
  FakeStorage,
} from '../../src/testing/index.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

const okRoute = (app: FastifyInstance) => {
  app.get('/__probe', async () => ({ ok: true }));
};

let current: TestApp | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

async function setup(opts: Parameters<typeof createTestApp>[0] = {}): Promise<TestApp> {
  current = await createTestApp({ configure: okRoute, ...opts });
  return current;
}

async function users(t: TestApp) {
  const { rows } = await t.db.query<{ auth_id: string; email: string }>(
    'SELECT auth_id, email FROM users ORDER BY user_id',
  );
  return rows;
}

async function errorLogCount(t: TestApp): Promise<number> {
  const { rows } = await t.db.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM error_logs');
  return Number(rows[0].n);
}

describe('buildApp', () => {
  it('builds an unstarted Fastify instance usable with inject', async () => {
    const deps: Deps = {
      db: await createTestDb(),
      clock: new FakeClock('2026-06-15T10:00:00Z'),
      sleep: new FakeSleep(),
      storage: new FakeStorage(),
      ocr: new FakeOcr(),
      push: new FakePush(),
      auth: new DevAuth(),
    };
    const app = buildApp(deps);
    try {
      expect(app.server.listening).toBe(false);
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ status: 'ok' });
      expect(app.server.listening).toBe(false);
    } finally {
      await app.close();
    }
  });
});

describe('GET /health', () => {
  it('returns {status:"ok"} without authentication', async () => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
    expect(await users(t)).toHaveLength(0);
  });
});

describe('auth middleware', () => {
  it('rejects a request without Authorization header with 401 UNAUTHENTICATED', async () => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url: '/__probe' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await users(t)).toHaveLength(0);
  });

  it.each([
    ['invalid token', 'Bearer not-a-dev-token'],
    ['empty bearer', 'Bearer '],
    ['non-bearer scheme', 'Basic dev:user@example.com'],
    ['token without scheme', 'dev:user@example.com'],
  ])('rejects %s with 401 UNAUTHENTICATED', async (_name, header) => {
    const t = await setup();
    const res = await t.app.inject({
      method: 'GET',
      url: '/__probe',
      headers: { authorization: header },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await users(t)).toHaveLength(0);
  });

  it('does not log UNAUTHENTICATED to error_logs', async () => {
    const t = await setup();
    await t.app.inject({ method: 'GET', url: '/__probe' });
    await t.app.inject({
      method: 'GET',
      url: '/__probe',
      headers: { authorization: 'Bearer garbage' },
    });
    expect(await errorLogCount(t)).toBe(0);
  });

  it('accepts a valid dev token and creates the user on first request', async () => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url: '/__probe', headers: t.headers() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
    expect(await users(t)).toEqual([
      expect.objectContaining({ auth_id: 'dev:user@example.com', email: 'user@example.com' }),
    ]);
  });

  it('does not duplicate the user on later requests', async () => {
    const t = await setup();
    for (let i = 0; i < 3; i++) {
      const res = await t.app.inject({ method: 'GET', url: '/__probe', headers: t.headers() });
      expect(res.statusCode).toBe(200);
    }
    expect(await users(t)).toHaveLength(1);
  });

  it('handles concurrent first requests of the same user', async () => {
    const t = await setup();
    const results = await Promise.all(
      [1, 2, 3].map(() => t.app.inject({ method: 'GET', url: '/__probe', headers: t.headers() })),
    );
    expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    expect(await users(t)).toHaveLength(1);
  });

  it('creates a separate user per identity', async () => {
    const t = await setup();
    await t.app.inject({ method: 'GET', url: '/__probe', headers: t.headers('alice@example.com') });
    await t.app.inject({ method: 'GET', url: '/__probe', headers: t.headers('bob@example.com') });
    const rows = await users(t);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ auth_id: 'dev:alice@example.com', email: 'alice@example.com' }),
        expect.objectContaining({ auth_id: 'dev:bob@example.com', email: 'bob@example.com' }),
      ]),
    );
  });

  it('passes the bearer token to deps.auth.verify and never updates the stored email', async () => {
    const tokens: string[] = [];
    let email = 'first@example.com';
    const auth: AuthVerifier = {
      async verify(token: string) {
        tokens.push(token);
        if (token !== 'tok-123') throw new Error('bad token');
        return { authId: 'auth-uuid-1', email };
      },
    };
    const t = await setup({ deps: { auth } });

    const first = await t.app.inject({
      method: 'GET',
      url: '/__probe',
      headers: { authorization: 'Bearer tok-123' },
    });
    expect(first.statusCode).toBe(200);
    expect(tokens).toContain('tok-123');

    email = 'changed@example.com';
    const second = await t.app.inject({
      method: 'GET',
      url: '/__probe',
      headers: { authorization: 'Bearer tok-123' },
    });
    expect(second.statusCode).toBe(200);

    expect(await users(t)).toEqual([
      expect.objectContaining({ auth_id: 'auth-uuid-1', email: 'first@example.com' }),
    ]);
  });

  it('maps any verifier exception to 401 UNAUTHENTICATED', async () => {
    const auth: AuthVerifier = {
      async verify() {
        throw new TypeError('verifier exploded');
      },
    };
    const t = await setup({ deps: { auth } });
    const res = await t.app.inject({
      method: 'GET',
      url: '/__probe',
      headers: { authorization: 'Bearer anything' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await users(t)).toHaveLength(0);
  });

  it('protects non-GET routes too', async () => {
    const t = await setup({
      configure: (app) => {
        app.post('/__probe-post', async () => ({ ok: true }));
      },
    });
    const denied = await t.app.inject({ method: 'POST', url: '/__probe-post', payload: {} });
    expect(denied.statusCode).toBe(401);
    expect(denied.json()).toMatchObject({ code: 'UNAUTHENTICATED' });

    const allowed = await t.app.inject({
      method: 'POST',
      url: '/__probe-post',
      payload: {},
      headers: t.headers(),
    });
    expect(allowed.statusCode).toBe(200);
  });
});
