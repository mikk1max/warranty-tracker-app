import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFunctionDeps, createTestDb, jpegBytes, pngBytes } from '../support';
import type { FunctionDeps } from '../support';
import { handle } from '../../functions/ocr-receipt/handler.ts';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const URL_ = 'http://functions.test/functions/v1/ocr-receipt';
const BUCKET = 'receipts';
const MAX = 2 * 1024 * 1024;

const RECEIPT_TEXT = [
  'MEDIA EXPERT Sp. z o.o.',
  'ul. Prosta 1, Warszawa',
  'Data: 12.05.2026',
  'Samsung Galaxy S24 3999,00',
  'Kabel USB 29,99',
  'SUMA PLN 4028,99',
].join('\n');

const post = (body: unknown) =>
  new Request(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('E5-03 ocr-receipt Edge Function', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let deps: FunctionDeps;
  let seq = 0;

  const newPath = (uid: string, ext = 'jpg') => `${uid}/e503-${++seq}.${ext}`;

  const put = async (path: string, data: Uint8Array, type = 'image/jpeg') => {
    await deps.files.upload(BUCKET, path, data, type);
  };

  const stored = (path: string) => deps.files.objects.has(`${BUCKET}/${path}`);

  const call = async (body: unknown, d: FunctionDeps = deps) => {
    const res = await handle(post(body), d);
    const json = (await res.json()) as Record<string, any>;
    return { status: res.status, json };
  };

  const draftsFor = async (uid: string) =>
    rows<{ draft_id: number; status: string; raw_image_path: string; extracted_data: Record<string, unknown> | null }>(
      await db.query(
        `SELECT draft_id::int AS draft_id, status::text AS status, raw_image_path::text AS raw_image_path, extracted_data
         FROM public.ocr_drafts WHERE user_id = $1::uuid ORDER BY draft_id`,
        [uid],
      ),
    );

  const draftCount = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.ocr_drafts`))[0].n;

  const logCount = async (uid: string | null, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id IS NOT DISTINCT FROM $1::uuid AND flow = 'FLOW_2' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e5-03a@example.com');
    userB = await db.createUser('e5-03b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(() => {
    deps = createFunctionDeps(db, { as: userA });
    deps.clock.set('2026-06-15T10:00:00Z');
    deps.ocr.setText(RECEIPT_TEXT);
  });

  describe('happy path', () => {
    it('recognizes a JPEG, creates a pending draft and returns draft_id, raw_image_path and extracted_data', async () => {
      const path = newPath(userA);
      const image = jpegBytes(64);
      await put(path, image);
      const before = (await draftsFor(userA)).length;

      const { status, json } = await call({ path });

      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: true, draft_id: expect.any(Number), raw_image_path: path });
      expect(json.extracted_data).toMatchObject({
        store_name: 'MEDIA EXPERT Sp. z o.o.',
        purchase_date: '2026-05-12',
        brand: 'Samsung',
        model: 'Galaxy S24',
      });

      expect(deps.ocr.calls).toHaveLength(1);
      expect(Array.from(deps.ocr.calls[0].image)).toEqual(Array.from(image));
      expect(deps.ocr.calls[0].contentType).toBe('image/jpeg');

      const drafts = await draftsFor(userA);
      expect(drafts).toHaveLength(before + 1);
      const row = drafts.find((d) => d.draft_id === json.draft_id);
      expect(row).toMatchObject({ status: 'pending', raw_image_path: path });
      expect(row?.extracted_data).toMatchObject(json.extracted_data);

      expect(stored(path)).toBe(true);
    });

    it('accepts a PNG image', async () => {
      const path = newPath(userA, 'png');
      await put(path, pngBytes(), 'image/png');
      const { status, json } = await call({ path });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: true, draft_id: expect.any(Number), raw_image_path: path });
      expect(deps.ocr.calls).toHaveLength(1);
      expect(deps.ocr.calls[0].contentType).toBe('image/png');
      expect(stored(path)).toBe(true);
    });

    it('accepts an image of exactly 2 MB', async () => {
      const path = newPath(userA);
      await put(path, jpegBytes(MAX));
      const { json } = await call({ path });
      expect(json).toMatchObject({ ok: true, draft_id: expect.any(Number) });
      expect(stored(path)).toBe(true);
    });

    it('returns only the found keys in extracted_data', async () => {
      deps.ocr.setText(['SKLEP ELEKTRO', 'Bosch Drill X1 299,00'].join('\n'));
      const path = newPath(userA);
      await put(path, jpegBytes());
      const { json } = await call({ path });
      expect(json).toMatchObject({ ok: true });
      expect(json.extracted_data).not.toHaveProperty('purchase_date');
      const row = (await draftsFor(userA)).find((d) => d.draft_id === json.draft_id);
      expect(row?.extracted_data ?? {}).not.toHaveProperty('purchase_date');
    });

    it('parses dates relative to the injected clock (today + 1 accepted)', async () => {
      deps.clock.set('2026-06-19T10:00:00Z');
      deps.ocr.setText(['SKLEP ELEKTRO', 'Data 20.06.2026', 'Bosch Drill X1 299,00'].join('\n'));
      const path = newPath(userA);
      await put(path, jpegBytes());
      const { json } = await call({ path });
      expect(json).toMatchObject({ ok: true, extracted_data: { purchase_date: '2026-06-20' } });
    });

    it('skips a date later than today + 1 according to the injected clock', async () => {
      deps.clock.set('2026-06-15T10:00:00Z');
      deps.ocr.setText(['SKLEP ELEKTRO', 'Data 20.06.2026', 'Bosch Drill X1 299,00'].join('\n'));
      const path = newPath(userA);
      await put(path, jpegBytes());
      const { json } = await call({ path });
      expect(json).toMatchObject({ ok: true });
      expect(json.extracted_data?.purchase_date).not.toBe('2026-06-20');
    });
  });

  describe('authentication', () => {
    it('returns UNAUTHENTICATED without a user and does not touch storage, OCR or drafts', async () => {
      const path = newPath(userA);
      await put(path, jpegBytes());
      const anon = createFunctionDeps(db);
      await anon.files.upload(BUCKET, path, jpegBytes(), 'image/jpeg');
      anon.ocr.setText(RECEIPT_TEXT);
      const before = await draftCount();

      const res = await handle(post({ path }), anon);
      const json = (await res.json()) as Record<string, unknown>;

      expect(json).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(anon.ocr.calls).toHaveLength(0);
      expect(anon.files.objects.has(`${BUCKET}/${path}`)).toBe(true);
      expect(await draftCount()).toBe(before);
    });
  });

  describe('path validation', () => {
    it.each([
      ['another user folder', (a: string, b: string) => `${b}/foreign.jpg`],
      ['no folder', () => 'scan.jpg'],
      ['uid without slash', (a: string) => `${a}scan.jpg`],
      ['uid nested deeper', (a: string) => `other/${a}/scan.jpg`],
      ['empty string', () => ''],
    ])('rejects a path outside <userId>/ (%s) with IMAGE_INVALID, logged in FLOW_2', async (_l, mk) => {
      const path = mk(userA, userB);
      if (path) await put(path, jpegBytes());
      const before = await draftCount();
      const logsBefore = await logCount(userA, 'IMAGE_INVALID');

      const { status, json } = await call({ path });

      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'IMAGE_INVALID' });
      expect(deps.ocr.calls).toHaveLength(0);
      expect(await draftCount()).toBe(before);
      expect(await logCount(userA, 'IMAGE_INVALID')).toBeGreaterThan(logsBefore);
      if (path) expect(stored(path)).toBe(true);
    });

    it.each([
      ['missing path', {}],
      ['non-string path', { path: 42 }],
    ])('rejects a body with %s as IMAGE_INVALID', async (_l, body) => {
      const before = await draftCount();
      const { status, json } = await call(body);
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'IMAGE_INVALID' });
      expect(deps.ocr.calls).toHaveLength(0);
      expect(await draftCount()).toBe(before);
    });
  });

  describe('image download', () => {
    it('returns IMAGE_INVALID when the image does not exist', async () => {
      const path = newPath(userA);
      const before = await draftCount();
      const logsBefore = await logCount(userA, 'IMAGE_INVALID');
      const { status, json } = await call({ path });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'IMAGE_INVALID' });
      expect(deps.ocr.calls).toHaveLength(0);
      expect(await draftCount()).toBe(before);
      expect(await logCount(userA, 'IMAGE_INVALID')).toBeGreaterThan(logsBefore);
    });

    it('returns UPLOAD_FAILED when storage download fails, logged in FLOW_2', async () => {
      const path = newPath(userA);
      await put(path, jpegBytes());
      deps.files.failNext('download');
      const before = await draftCount();
      const logsBefore = await logCount(userA, 'UPLOAD_FAILED');
      const { status, json } = await call({ path });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'UPLOAD_FAILED' });
      expect(deps.ocr.calls).toHaveLength(0);
      expect(await draftCount()).toBe(before);
      expect(await logCount(userA, 'UPLOAD_FAILED')).toBeGreaterThan(logsBefore);
    });
  });

  describe('image signature and size', () => {
    it.each([
      ['GIF bytes', new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]), 'image/jpeg'],
      ['PDF bytes', new TextEncoder().encode('%PDF-1.4 not an image'), 'image/png'],
      ['text bytes', new TextEncoder().encode('hello world, not an image'), 'image/jpeg'],
      ['empty file', new Uint8Array(0), 'image/jpeg'],
    ])('rejects %s with IMAGE_INVALID and deletes the image', async (_l, data, type) => {
      const path = newPath(userA);
      await put(path, data, type);
      const before = await draftCount();
      const logsBefore = await logCount(userA, 'IMAGE_INVALID');
      const { status, json } = await call({ path });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'IMAGE_INVALID' });
      expect(deps.ocr.calls).toHaveLength(0);
      expect(stored(path)).toBe(false);
      expect(await draftCount()).toBe(before);
      expect(await logCount(userA, 'IMAGE_INVALID')).toBeGreaterThan(logsBefore);
    });

    it('rejects a JPEG larger than 2 MB with IMAGE_INVALID and deletes the image', async () => {
      const path = newPath(userA);
      await put(path, jpegBytes(MAX + 1));
      const before = await draftCount();
      const { status, json } = await call({ path });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'IMAGE_INVALID' });
      expect(deps.ocr.calls).toHaveLength(0);
      expect(stored(path)).toBe(false);
      expect(await draftCount()).toBe(before);
    });
  });

  describe('OCR errors', () => {
    it('returns OCR_FAILED when recognize throws, deletes the image and creates no draft', async () => {
      deps.ocr.failWith(new Error('timeout'));
      const path = newPath(userA);
      await put(path, jpegBytes());
      const before = await draftCount();
      const logsBefore = await logCount(userA, 'OCR_FAILED');
      const { status, json } = await call({ path });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'OCR_FAILED' });
      expect(deps.ocr.calls).toHaveLength(1);
      expect(stored(path)).toBe(false);
      expect(await draftCount()).toBe(before);
      expect(await logCount(userA, 'OCR_FAILED')).toBeGreaterThan(logsBefore);
    });

    it.each([
      ['empty text', ''],
      ['only a date', 'Data 12.05.2026'],
    ])('returns OCR_UNREADABLE for %s, deletes the image and creates no draft', async (_l, text) => {
      deps.ocr.setText(text);
      const path = newPath(userA);
      await put(path, jpegBytes());
      const before = await draftCount();
      const logsBefore = await logCount(userA, 'OCR_UNREADABLE');
      const { status, json } = await call({ path });
      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: false, code: 'OCR_UNREADABLE' });
      expect(stored(path)).toBe(false);
      expect(await draftCount()).toBe(before);
      expect(await logCount(userA, 'OCR_UNREADABLE')).toBeGreaterThan(logsBefore);
    });

    it('a retry after OCR_FAILED with a newly uploaded image succeeds', async () => {
      deps.ocr.failWith(new Error('boom'));
      const first = newPath(userA);
      await put(first, jpegBytes());
      expect((await call({ path: first })).json).toMatchObject({ ok: false, code: 'OCR_FAILED' });

      deps.ocr.setText(RECEIPT_TEXT);
      const second = newPath(userA);
      await put(second, jpegBytes());
      const { json } = await call({ path: second });
      expect(json).toMatchObject({ ok: true, draft_id: expect.any(Number), raw_image_path: second });
      expect(stored(second)).toBe(true);
    });
  });

  describe('user isolation', () => {
    it('drafts are created for the calling user only', async () => {
      const depsB = createFunctionDeps(db, { as: userB });
      depsB.ocr.setText(RECEIPT_TEXT);
      const path = newPath(userB);
      await depsB.files.upload(BUCKET, path, jpegBytes(), 'image/jpeg');
      const { json } = await call({ path }, depsB);
      expect(json).toMatchObject({ ok: true, draft_id: expect.any(Number) });

      expect((await draftsFor(userB)).some((d) => d.draft_id === json.draft_id)).toBe(true);
      expect((await draftsFor(userA)).some((d) => d.draft_id === json.draft_id)).toBe(false);

      const seen = rows<{ n: number }>(
        await db.asUser(userA).query(`SELECT count(*)::int AS n FROM public.ocr_drafts WHERE draft_id = $1`, [json.draft_id]),
      )[0].n;
      expect(seen).toBe(0);
    });
  });
});
