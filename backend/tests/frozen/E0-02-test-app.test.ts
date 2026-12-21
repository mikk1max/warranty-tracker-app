import { describe, it, expect, afterEach } from 'vitest';
import {
  createTestApp,
  faultyDb,
  FakeClock,
  FakeOcr,
  FakePush,
  FakeStorage,
} from '../../src/testing/index.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

let current: TestApp | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

function lowerKeys(h: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
}

describe('createTestApp', () => {
  it('returns app, db, deps and fakes wired together with defaults', async () => {
    const t = (current = await createTestApp());
    expect(t.fakes.clock).toBeInstanceOf(FakeClock);
    expect(t.fakes.clock.now().toISOString()).toBe('2026-06-15T10:00:00.000Z');
    expect(t.fakes.clock.today()).toBe('2026-06-15');
    expect(t.fakes.storage).toBeInstanceOf(FakeStorage);
    expect(t.fakes.ocr).toBeInstanceOf(FakeOcr);
    expect(t.fakes.push).toBeInstanceOf(FakePush);
    expect(typeof t.fakes.sleep).toBe('function');
    expect(Array.isArray(t.fakes.sleep.calls)).toBe(true);

    expect(t.deps.clock).toBe(t.fakes.clock);
    expect(t.deps.sleep).toBe(t.fakes.sleep);
    expect(t.deps.storage).toBe(t.fakes.storage);
    expect(t.deps.ocr).toBe(t.fakes.ocr);
    expect(t.deps.push).toBe(t.fakes.push);
    expect(typeof t.deps.auth.verify).toBe('function');

    const res = await t.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('applies all migrations by default', async () => {
    const t = (current = await createTestApp());
    const { rows } = await t.db.query<{ version: string }>('SELECT version FROM schema_migrations');
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.some((r) => r.version.startsWith('0001'))).toBe(true);
    await t.db.query('SELECT user_id, auth_id, email FROM users');
    await t.db.query('SELECT error_id FROM error_logs');
  });

  it('until limits applied migrations', async () => {
    const t = (current = await createTestApp({ until: '0001' }));
    const { rows } = await t.db.query<{ version: string }>('SELECT version FROM schema_migrations');
    expect(rows).toHaveLength(1);
    expect(rows[0].version.startsWith('0001')).toBe(true);
    const res = await t.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
  });

  it('headers() gives a dev bearer token, default user@example.com', async () => {
    const t = (current = await createTestApp());
    expect(lowerKeys(t.headers())).toMatchObject({ authorization: 'Bearer dev:user@example.com' });
    expect(lowerKeys(t.headers('other@example.com'))).toMatchObject({
      authorization: 'Bearer dev:other@example.com',
    });
  });

  it('configure adds routes before ready, and they are behind auth', async () => {
    const t = (current = await createTestApp({
      configure: (app) => {
        app.get('/__echo', async () => ({ echoed: true }));
      },
    }));
    const denied = await t.app.inject({ method: 'GET', url: '/__echo' });
    expect(denied.statusCode).toBe(401);
    const res = await t.app.inject({ method: 'GET', url: '/__echo', headers: t.headers() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ echoed: true });
  });

  it('deps overrides replace the defaults', async () => {
    const clock = new FakeClock('2027-01-31T08:00:00Z');
    const t = (current = await createTestApp({ deps: { clock } }));
    expect(t.deps.clock).toBe(clock);
    expect(t.deps.clock.today()).toBe('2027-01-31');
  });

  it('wrapDb wraps deps.db while db stays the raw database', async () => {
    const t = (current = await createTestApp({
      wrapDb: (db) => faultyDb(db, { failOn: /insert\s+into\s+users/i }),
    }));
    expect(t.deps.db).not.toBe(t.db);

    const res = await t.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);

    await expect(
      t.deps.db.query("INSERT INTO users (auth_id, email) VALUES ('x', 'x@example.com')"),
    ).rejects.toThrow('injected db failure');

    await t.db.query("INSERT INTO users (auth_id, email) VALUES ('y', 'y@example.com')");
    const { rows } = await t.db.query<{ auth_id: string }>('SELECT auth_id FROM users');
    expect(rows).toEqual([expect.objectContaining({ auth_id: 'y' })]);
  });

  it('the app uses the wrapped db: a failing user upsert fails the request with 5xx', async () => {
    const t = (current = await createTestApp({
      configure: (app) => {
        app.get('/__probe', async () => ({ ok: true }));
      },
      wrapDb: (db) => faultyDb(db, { failOn: /insert\s+into\s+users/i }),
    }));
    const res = await t.app.inject({ method: 'GET', url: '/__probe', headers: t.headers() });
    expect(res.statusCode).toBe(500);
    const { rows } = await t.db.query('SELECT user_id FROM users');
    expect(rows).toHaveLength(0);
  });

  it('close() resolves', async () => {
    const t = await createTestApp();
    await expect(t.close()).resolves.toBeUndefined();
  });
});
