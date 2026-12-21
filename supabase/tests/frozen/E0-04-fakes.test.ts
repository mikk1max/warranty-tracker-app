import { describe, expect, it } from 'vitest';
import type { Clock, FileStore, OcrService, PushMessage, PushResult, PushService } from '../../functions/_shared/ports.ts';
import { FakeClock, FakeFileStore, FakeOcr, FakePush, jpegBytes, pngBytes } from '../support';

const JPEG_SIG = [0xff, 0xd8, 0xff];
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
type Listed = { path: string; createdAt: string };
const bytes =(s: string) => new TextEncoder().encode(s);
const msg = (token: string, product_id = 1): PushMessage => ({ token, title: 't', body: 'b', data: { product_id } });

describe('E0-04 FakeClock', () => {
  it('implements Clock with now() and UTC today()', () => {
    const clock: Clock = new FakeClock('2026-06-15T10:00:00Z');
    expect(clock.now().toISOString()).toBe('2026-06-15T10:00:00.000Z');
    expect(clock.today()).toBe('2026-06-15');
  });

  it('today() is the UTC date', () => {
    const clock = new FakeClock('2026-06-15T23:30:00Z');
    expect(clock.today()).toBe('2026-06-15');
  });

  it('advanceMinutes moves time forward by minutes', () => {
    const clock = new FakeClock('2026-06-15T10:00:00Z');
    clock.advanceMinutes(1);
    expect(clock.now().toISOString()).toBe('2026-06-15T10:01:00.000Z');
    clock.advanceMinutes(5);
    expect(clock.now().toISOString()).toBe('2026-06-15T10:06:00.000Z');
    clock.advanceMinutes(15);
    expect(clock.now().toISOString()).toBe('2026-06-15T10:21:00.000Z');
  });

  it('advanceMinutes crosses midnight and changes today()', () => {
    const clock = new FakeClock('2026-06-15T23:50:00Z');
    clock.advanceMinutes(15);
    expect(clock.now().toISOString()).toBe('2026-06-16T00:05:00.000Z');
    expect(clock.today()).toBe('2026-06-16');
  });

  it('advanceDays and set', () => {
    const clock = new FakeClock('2026-02-28T09:00:00Z');
    clock.advanceDays(1);
    expect(clock.today()).toBe('2026-03-01');
    expect(clock.now().toISOString()).toBe('2026-03-01T09:00:00.000Z');
    clock.set('2028-02-29T00:00:00Z');
    expect(clock.today()).toBe('2028-02-29');
    expect(clock.now().toISOString()).toBe('2028-02-29T00:00:00.000Z');
  });
});

describe('E0-04 FakeOcr', () => {
  it('returns the configured text and records calls', async () => {
    const ocr = new FakeOcr();
    const svc: OcrService = ocr;
    ocr.setText('SHOP\nTOTAL 10.00');
    await expect(svc.recognize(jpegBytes(), 'image/jpeg')).resolves.toBe('SHOP\nTOTAL 10.00');
    expect(ocr.calls).toHaveLength(1);
    await svc.recognize(pngBytes(), 'image/png');
    expect(ocr.calls).toHaveLength(2);
  });

  it('failWith makes recognize reject', async () => {
    const ocr = new FakeOcr();
    ocr.failWith(new Error('timeout'));
    await expect(ocr.recognize(jpegBytes(), 'image/jpeg')).rejects.toThrow();
  });
});

describe('E0-04 FakePush', () => {
  it('returns ok for every message and records sent messages', async () => {
    const push = new FakePush();
    const svc: PushService = push;
    const res = await svc.send([msg('tok-a', 1), msg('tok-b', 2)]);
    expect(res).toHaveLength(2);
    expect(res).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token: 'tok-a', status: 'ok' }),
        expect.objectContaining({ token: 'tok-b', status: 'ok' }),
      ]),
    );
    expect(push.sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token: 'tok-a', data: { product_id: 1 } }),
        expect.objectContaining({ token: 'tok-b', data: { product_id: 2 } }),
      ]),
    );
  });

  it('invalidTokens yield invalid_token only for those tokens', async () => {
    const push = new FakePush();
    push.invalidTokens.add('bad');
    const res = await push.send([msg('bad'), msg('good')]);
    expect(res.find((r: PushResult) => r.token === 'bad')).toMatchObject({ status: 'invalid_token' });
    expect(res.find((r: PushResult) => r.token === 'good')).toMatchObject({ status: 'ok' });
  });

  it('failTokens yield error only for those tokens', async () => {
    const push = new FakePush();
    push.failTokens.add('flaky');
    const res = await push.send([msg('flaky'), msg('good')]);
    expect(res.find((r: PushResult) => r.token === 'flaky')).toMatchObject({ status: 'error' });
    expect(res.find((r: PushResult) => r.token === 'good')).toMatchObject({ status: 'ok' });
  });

  it('failTimes(n) fails the next n send calls, then succeeds', async () => {
    const push = new FakePush();
    push.failTimes(2);
    const r1 = await push.send([msg('a'), msg('b')]);
    expect(r1.every((r: PushResult) => r.status === 'error')).toBe(true);
    expect(r1).toHaveLength(2);
    const r2 = await push.send([msg('a')]);
    expect(r2).toEqual([expect.objectContaining({ token: 'a', status: 'error' })]);
    const r3 = await push.send([msg('a')]);
    expect(r3).toEqual([expect.objectContaining({ token: 'a', status: 'ok' })]);
  });
});

describe('E0-04 FakeFileStore', () => {
  it('upload stores bytes in objects under <bucket>/<path> and download returns them', async () => {
    const files = new FakeFileStore();
    const store: FileStore = files;
    const data = jpegBytes();
    await store.upload('receipts', 'u1/a.jpg', data, 'image/jpeg');
    expect(files.objects.has('receipts/u1/a.jpg')).toBe(true);
    expect(Array.from(files.objects.get('receipts/u1/a.jpg')!)).toEqual(Array.from(data));
    const got = await store.download('receipts', 'u1/a.jpg');
    expect(got).not.toBeNull();
    expect(got!.contentType).toBe('image/jpeg');
    expect(Array.from(got!.data)).toEqual(Array.from(data));
  });

  it('download of a missing object returns null', async () => {
    const files = new FakeFileStore();
    await expect(files.download('receipts', 'u1/missing.jpg')).resolves.toBeNull();
  });

  it('remove deletes only the given paths', async () => {
    const files = new FakeFileStore();
    await files.upload('receipts', 'u1/a.jpg', jpegBytes(), 'image/jpeg');
    await files.upload('receipts', 'u1/b.png', pngBytes(), 'image/png');
    await files.remove('receipts', ['u1/a.jpg']);
    expect(files.objects.has('receipts/u1/a.jpg')).toBe(false);
    expect(files.objects.has('receipts/u1/b.png')).toBe(true);
  });

  it('list returns paths under the prefix in the bucket with createdAt; setCreatedAt overrides it', async () => {
    const files = new FakeFileStore();
    await files.upload('exports', 'u1/1-a.csv', bytes('x'), 'text/csv');
    await files.upload('exports', 'u1/2-b.csv', bytes('y'), 'text/csv');
    await files.upload('exports', 'u2/3-c.csv', bytes('z'), 'text/csv');
    await files.upload('receipts', 'u1/r.jpg', jpegBytes(), 'image/jpeg');
    files.setCreatedAt('exports', 'u1/1-a.csv', '2026-06-13T08:00:00Z');

    const listed = await files.list('exports', 'u1/');
    expect(listed.map((o: Listed) => o.path).sort()).toEqual(['u1/1-a.csv', 'u1/2-b.csv']);
    const a = listed.find((o: Listed) => o.path === 'u1/1-a.csv')!;
    expect(new Date(a.createdAt).toISOString()).toBe('2026-06-13T08:00:00.000Z');
    const b = listed.find((o: Listed) => o.path === 'u1/2-b.csv')!;
    expect(Number.isNaN(new Date(b.createdAt).getTime())).toBe(false);

    const all = await files.list('exports', '');
    expect(all.map((o: Listed) => o.path).sort()).toEqual(['u1/1-a.csv', 'u1/2-b.csv', 'u2/3-c.csv']);
  });

  it('signedUrl returns a non-empty string and records {bucket, path, ttlSeconds}', async () => {
    const files = new FakeFileStore();
    await files.upload('exports', 'u1/1-a.csv', bytes('x'), 'text/csv');
    const url = await files.signedUrl('exports', 'u1/1-a.csv', 86400);
    expect(typeof url).toBe('string');
    expect(url.length).toBeGreaterThan(0);
    expect(files.signed).toEqual(
      expect.arrayContaining([expect.objectContaining({ bucket: 'exports', path: 'u1/1-a.csv', ttlSeconds: 86400 })]),
    );
  });

  it('failNext(download) fails exactly one download and no other operation', async () => {
    const files = new FakeFileStore();
    await files.upload('receipts', 'u1/a.jpg', jpegBytes(), 'image/jpeg');
    files.failNext('download');
    await files.upload('receipts', 'u1/b.jpg', jpegBytes(), 'image/jpeg');
    await expect(files.list('receipts', 'u1/')).resolves.toHaveLength(2);
    await expect(files.download('receipts', 'u1/a.jpg')).rejects.toThrow();
    await expect(files.download('receipts', 'u1/a.jpg')).resolves.not.toBeNull();
  });

  it('failNext(upload) fails one upload without storing it', async () => {
    const files = new FakeFileStore();
    files.failNext('upload');
    await expect(files.upload('receipts', 'u1/a.jpg', jpegBytes(), 'image/jpeg')).rejects.toThrow();
    expect(files.objects.has('receipts/u1/a.jpg')).toBe(false);
    await files.upload('receipts', 'u1/a.jpg', jpegBytes(), 'image/jpeg');
    expect(files.objects.has('receipts/u1/a.jpg')).toBe(true);
  });

  it('failNext(remove) fails one remove and keeps the object', async () => {
    const files = new FakeFileStore();
    await files.upload('receipts', 'u1/a.jpg', jpegBytes(), 'image/jpeg');
    files.failNext('remove');
    await expect(files.remove('receipts', ['u1/a.jpg'])).rejects.toThrow();
    expect(files.objects.has('receipts/u1/a.jpg')).toBe(true);
    await files.remove('receipts', ['u1/a.jpg']);
    expect(files.objects.has('receipts/u1/a.jpg')).toBe(false);
  });

  it('failNext(list) fails one list', async () => {
    const files = new FakeFileStore();
    await files.upload('exports', 'u1/a.csv', bytes('x'), 'text/csv');
    files.failNext('list');
    await expect(files.list('exports', '')).rejects.toThrow();
    await expect(files.list('exports', '')).resolves.toHaveLength(1);
  });

  it('failNext(signedUrl) fails one signedUrl', async () => {
    const files = new FakeFileStore();
    await files.upload('exports', 'u1/a.csv', bytes('x'), 'text/csv');
    files.failNext('signedUrl');
    await expect(files.signedUrl('exports', 'u1/a.csv', 60)).rejects.toThrow();
    await expect(files.signedUrl('exports', 'u1/a.csv', 60)).resolves.toEqual(expect.any(String));
  });
});

describe('E0-04 jpegBytes / pngBytes', () => {
  it('jpegBytes() starts with the JPEG signature and is small', () => {
    const b = jpegBytes();
    expect(b).toBeInstanceOf(Uint8Array);
    expect(Array.from(b.slice(0, 3))).toEqual(JPEG_SIG);
    expect(b.length).toBeGreaterThan(3);
    expect(b.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  });

  it('jpegBytes(size) has exactly the requested size and the JPEG signature', () => {
    const big = jpegBytes(2 * 1024 * 1024 + 1);
    expect(big.length).toBe(2 * 1024 * 1024 + 1);
    expect(Array.from(big.slice(0, 3))).toEqual(JPEG_SIG);
    const exact = jpegBytes(2 * 1024 * 1024);
    expect(exact.length).toBe(2 * 1024 * 1024);
    expect(jpegBytes(1000).length).toBe(1000);
  });

  it('pngBytes() starts with the PNG signature and is small', () => {
    const b = pngBytes();
    expect(b).toBeInstanceOf(Uint8Array);
    expect(Array.from(b.slice(0, 8))).toEqual(PNG_SIG);
    expect(b.length).toBeGreaterThan(8);
    expect(b.length).toBeLessThanOrEqual(2 * 1024 * 1024);
  });
});
