import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorage, registerFileRoute } from '../../src/storage/local.js';
import { createTestApp, FakeClock, jpegBuffer, pngBuffer } from '../../src/testing/index.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

const BASE = 'http://localhost:3000';
const NOW = '2026-06-15T10:00:00Z';

let dir: string;
let clock: FakeClock;
let storage: LocalStorage;
let t: TestApp;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wt-e004-route-'));
  clock = new FakeClock(NOW);
  storage = new LocalStorage({ dir, secret: 'route-secret', clock, publicBaseUrl: BASE });
  t = await createTestApp({ configure: (app) => registerFileRoute(app, storage) });
});

afterEach(async () => {
  await t.close();
  await rm(dir, { recursive: true, force: true });
});

const pathOf = (signed: string): string => {
  const u = new URL(signed);
  return u.pathname + u.search;
};

async function errorLogCount(): Promise<number> {
  const { rows } = await t.db.query<{ n: number | string }>('SELECT COUNT(*) AS n FROM error_logs');
  return Number(rows[0].n);
}

describe('GET /files/*', () => {
  it('serves the file with its content type without authentication', async () => {
    const data = pngBuffer();
    const url = await storage.put('receipts/p1.png', data, 'image/png');
    const signed = await storage.signedUrl(url, 900);
    const res = await t.app.inject({ method: 'GET', url: pathOf(signed) });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^image\/png/);
    expect(res.rawPayload.equals(data)).toBe(true);
  });

  it('serves JPEG and CSV content types', async () => {
    const jpg = await storage.put('receipts/j.jpg', jpegBuffer(), 'image/jpeg');
    const csv = await storage.put('exports/1781517600-u.csv', Buffer.from('a,b\n'), 'text/csv');
    const r1 = await t.app.inject({ method: 'GET', url: pathOf(await storage.signedUrl(jpg, 900)) });
    const r2 = await t.app.inject({ method: 'GET', url: pathOf(await storage.signedUrl(csv, 86400)) });
    expect(r1.statusCode).toBe(200);
    expect(r1.headers['content-type']).toMatch(/^image\/jpeg/);
    expect(r2.statusCode).toBe(200);
    expect(r2.headers['content-type']).toMatch(/^text\/csv/);
    expect(r2.body).toBe('a,b\n');
  });

  it('still works shortly before expiry', async () => {
    const url = await storage.put('receipts/p2.png', pngBuffer(), 'image/png');
    const signed = await storage.signedUrl(url, 900);
    clock.set('2026-06-15T10:14:59Z');
    const res = await t.app.inject({ method: 'GET', url: pathOf(signed) });
    expect(res.statusCode).toBe(200);
  });

  it('returns 403 FORBIDDEN after expiry', async () => {
    const url = await storage.put('receipts/p3.png', pngBuffer(), 'image/png');
    const signed = await storage.signedUrl(url, 900);
    clock.set('2026-06-15T10:15:01Z');
    const res = await t.app.inject({ method: 'GET', url: pathOf(signed) });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('returns 403 for a tampered signature', async () => {
    const url = await storage.put('receipts/p4.png', pngBuffer(), 'image/png');
    const u = new URL(await storage.signedUrl(url, 900));
    const sig = u.searchParams.get('sig')!;
    u.searchParams.set('sig', (sig[0] === 'a' ? 'b' : 'a') + sig.slice(1));
    const res = await t.app.inject({ method: 'GET', url: u.pathname + u.search });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('returns 403 when exp is extended without re-signing', async () => {
    const url = await storage.put('receipts/p5.png', pngBuffer(), 'image/png');
    const u = new URL(await storage.signedUrl(url, 900));
    u.searchParams.set('exp', String(Number(u.searchParams.get('exp')) + 86400));
    const res = await t.app.inject({ method: 'GET', url: u.pathname + u.search });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('returns 403 when a signature for one key is used for another key', async () => {
    const a = await storage.put('receipts/a.png', pngBuffer(), 'image/png');
    await storage.put('receipts/b.png', pngBuffer(), 'image/png');
    const u = new URL(await storage.signedUrl(a, 900));
    const res = await t.app.inject({ method: 'GET', url: '/files/receipts/b.png' + u.search });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('returns 403 when signature or exp is missing', async () => {
    const url = await storage.put('receipts/p6.png', pngBuffer(), 'image/png');
    const u = new URL(await storage.signedUrl(url, 900));
    const noSig = await t.app.inject({ method: 'GET', url: `${u.pathname}?exp=${u.searchParams.get('exp')}` });
    const noExp = await t.app.inject({ method: 'GET', url: `${u.pathname}?sig=${u.searchParams.get('sig')}` });
    const none = await t.app.inject({ method: 'GET', url: u.pathname });
    for (const res of [noSig, noExp, none]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  it('rejects a URL signed with a different secret', async () => {
    const other = new LocalStorage({ dir, secret: 'another-secret', clock, publicBaseUrl: BASE });
    const url = await other.put('receipts/p7.png', pngBuffer(), 'image/png');
    const res = await t.app.inject({ method: 'GET', url: pathOf(await other.signedUrl(url, 900)) });
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ code: 'FORBIDDEN' });
  });

  it('ignores Authorization: works with and without a valid token', async () => {
    const url = await storage.put('receipts/p8.png', pngBuffer(), 'image/png');
    const path = pathOf(await storage.signedUrl(url, 900));
    const withAuth = await t.app.inject({ method: 'GET', url: path, headers: t.headers() });
    const badAuth = await t.app.inject({ method: 'GET', url: path, headers: { authorization: 'Bearer nope' } });
    expect(withAuth.statusCode).toBe(200);
    expect(badAuth.statusCode).toBe(200);
  });

  it('does not log FORBIDDEN to error_logs', async () => {
    const url = await storage.put('receipts/p9.png', pngBuffer(), 'image/png');
    const signed = await storage.signedUrl(url, 900);
    clock.set('2026-06-16T10:00:00Z');
    const before = await errorLogCount();
    const res = await t.app.inject({ method: 'GET', url: pathOf(signed) });
    expect(res.statusCode).toBe(403);
    const bad = await t.app.inject({ method: 'GET', url: '/files/receipts/p9.png?exp=1&sig=zz' });
    expect(bad.statusCode).toBe(403);
    expect(await errorLogCount()).toBe(before);
  });
});
