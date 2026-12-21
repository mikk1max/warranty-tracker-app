import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStorage } from '../../src/storage/local.js';
import { FakeClock, jpegBuffer, pngBuffer } from '../../src/testing/index.js';

const BASE = 'http://localhost:3000';
const NOW = '2026-06-15T10:00:00Z';
const NOW_UNIX = Date.parse(NOW) / 1000;

let dir: string;
let clock: FakeClock;
let storage: LocalStorage;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wt-e004-'));
  clock = new FakeClock(NOW);
  storage = new LocalStorage({ dir, secret: 'test-secret', clock, publicBaseUrl: BASE });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('LocalStorage put/get/delete', () => {
  it('put returns local://<key> and stores the file under dir', async () => {
    const data = jpegBuffer();
    const url = await storage.put('receipts/abc.jpg', data, 'image/jpeg');
    expect(url).toBe('local://receipts/abc.jpg');
    const onDisk = await readFile(join(dir, 'receipts', 'abc.jpg'));
    expect(onDisk.equals(data)).toBe(true);
  });

  it('get returns data and content type', async () => {
    const data = pngBuffer();
    const url = await storage.put('receipts/x.png', data, 'image/png');
    const got = await storage.get(url);
    expect(got).not.toBeNull();
    expect(got!.data.equals(data)).toBe(true);
    expect(got!.contentType).toBe('image/png');
  });

  it('content type survives a new LocalStorage instance on the same dir', async () => {
    const data = Buffer.from('a,b\n1,2\n');
    const url = await storage.put('exports/1781517600-u1.csv', data, 'text/csv');
    const other = new LocalStorage({ dir, secret: 'test-secret', clock, publicBaseUrl: BASE });
    const got = await other.get(url);
    expect(got!.data.equals(data)).toBe(true);
    expect(got!.contentType).toBe('text/csv');
  });

  it('get of a missing object returns null', async () => {
    expect(await storage.get('local://receipts/missing.jpg')).toBeNull();
  });

  it('delete removes the object; get then returns null', async () => {
    const url = await storage.put('receipts/del.jpg', jpegBuffer(), 'image/jpeg');
    await storage.delete(url);
    expect(await storage.get(url)).toBeNull();
    expect(existsSync(join(dir, 'receipts', 'del.jpg'))).toBe(false);
  });

  it('delete of a missing object does not throw', async () => {
    await expect(storage.delete('local://receipts/nothing.jpg')).resolves.toBeUndefined();
  });

  it('put overwrites an existing key', async () => {
    const url = await storage.put('receipts/same.jpg', jpegBuffer(), 'image/jpeg');
    await storage.put('receipts/same.jpg', pngBuffer(), 'image/png');
    const got = await storage.get(url);
    expect(got!.data.equals(pngBuffer())).toBe(true);
    expect(got!.contentType).toBe('image/png');
  });
});

describe('LocalStorage list', () => {
  it('returns [] for an empty storage', async () => {
    expect(await storage.list('exports/')).toEqual([]);
  });

  it('returns object URLs of keys starting with prefix only', async () => {
    await storage.put('receipts/a.jpg', jpegBuffer(), 'image/jpeg');
    await storage.put('receipts/b.png', pngBuffer(), 'image/png');
    await storage.put('exports/1781517600-u1.csv', Buffer.from('x'), 'text/csv');
    await storage.put('exports/1781517601-u2.pdf', Buffer.from('%PDF'), 'application/pdf');

    const exportsList = await storage.list('exports/');
    expect(exportsList).toHaveLength(2);
    expect(exportsList).toEqual(
      expect.arrayContaining(['local://exports/1781517600-u1.csv', 'local://exports/1781517601-u2.pdf']),
    );

    const receipts = await storage.list('receipts/');
    expect(receipts).toHaveLength(2);
    expect(receipts).toEqual(expect.arrayContaining(['local://receipts/a.jpg', 'local://receipts/b.png']));

    expect(await storage.list('exports/1781517600')).toEqual(['local://exports/1781517600-u1.csv']);
    expect(await storage.list('nothing/')).toEqual([]);
  });

  it('does not list deleted objects', async () => {
    const url = await storage.put('exports/1-a.csv', Buffer.from('x'), 'text/csv');
    await storage.put('exports/2-b.csv', Buffer.from('y'), 'text/csv');
    await storage.delete(url);
    expect(await storage.list('exports/')).toEqual(['local://exports/2-b.csv']);
  });
});

describe('LocalStorage signedUrl', () => {
  const pattern = /^http:\/\/localhost:3000\/files\/receipts\/s\.jpg\?exp=(\d+)&sig=([A-Za-z0-9_\-]+)$/;

  it('returns an absolute URL with exp = now + ttl and a signature', async () => {
    const url = await storage.put('receipts/s.jpg', jpegBuffer(), 'image/jpeg');
    const signed = await storage.signedUrl(url, 900);
    const m = pattern.exec(signed);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBe(NOW_UNIX + 900);
  });

  it('expiry follows the injected clock', async () => {
    const url = await storage.put('receipts/s.jpg', jpegBuffer(), 'image/jpeg');
    clock.advanceDays(1);
    const signed = await storage.signedUrl(url, 86400);
    expect(Number(pattern.exec(signed)![1])).toBe(NOW_UNIX + 86400 + 86400);
  });

  it('is deterministic for same key, clock and secret', async () => {
    const url = await storage.put('receipts/s.jpg', jpegBuffer(), 'image/jpeg');
    expect(await storage.signedUrl(url, 900)).toBe(await storage.signedUrl(url, 900));
  });

  it('signature depends on the secret', async () => {
    const url = await storage.put('receipts/s.jpg', jpegBuffer(), 'image/jpeg');
    const other = new LocalStorage({ dir, secret: 'other-secret', clock, publicBaseUrl: BASE });
    const a = pattern.exec(await storage.signedUrl(url, 900))!;
    const b = pattern.exec(await other.signedUrl(url, 900))!;
    expect(a[1]).toBe(b[1]);
    expect(a[2]).not.toBe(b[2]);
  });

  it('signature depends on the key and the expiry', async () => {
    const u1 = await storage.put('receipts/s.jpg', jpegBuffer(), 'image/jpeg');
    const u2 = await storage.put('receipts/t.jpg', jpegBuffer(), 'image/jpeg');
    const sig = (s: string) => new URL(s).searchParams.get('sig');
    expect(sig(await storage.signedUrl(u1, 900))).not.toBe(sig(await storage.signedUrl(u2, 900)));
    expect(sig(await storage.signedUrl(u1, 900))).not.toBe(sig(await storage.signedUrl(u1, 901)));
  });

  it('uses the configured publicBaseUrl', async () => {
    const lan = new LocalStorage({ dir, secret: 'test-secret', clock, publicBaseUrl: 'http://192.168.1.20:4000' });
    const url = await lan.put('exports/1-a.csv', Buffer.from('x'), 'text/csv');
    expect(await lan.signedUrl(url, 86400)).toMatch(
      /^http:\/\/192\.168\.1\.20:4000\/files\/exports\/1-a\.csv\?exp=\d+&sig=[A-Za-z0-9_\-]+$/,
    );
  });
});
