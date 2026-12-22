import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFunctionDeps, createTestDb } from '../support';
import type { FunctionDeps } from '../support';
import { handle } from '../../functions/export-products/handler.ts';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const URL_ = 'http://functions.test/functions/v1/export-products';
const NOW = '2026-06-15T10:00:00Z';
const DAY_S = 86400;
const HEADER =
  'brand,model,serial_number,store_name,purchase_date,statutory_expiry,commercial_expiry,last_service_date,repairs_count,repairs_total_cost,receipt_link';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const post = (body: unknown) =>
  new Request(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const link = (bucket: string, path: string) => `https://fake.storage.test/${bucket}/${path}?ttl=${DAY_S}`;

describe('E6-02 export-products Edge Function (CSV)', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let pA1: number;
  let pA2: number;
  let pA3: number;
  let pB1: number;
  let deps: FunctionDeps;

  const register = async (uid: string, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('register_product', { p, p_now: NOW });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const addRepair = async (uid: string, productId: number, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('add_repair', { p_product_id: productId, p, p_now: NOW });
    expect(res).toMatchObject({ ok: true });
  };

  const call = async (body: unknown, d: FunctionDeps = deps) => {
    const res = await handle(post(body), d);
    const json = (await res.json()) as Record<string, any>;
    return { status: res.status, json };
  };

  const exportKeys = (d: FunctionDeps = deps) => [...d.files.objects.keys()].filter((k) => k.startsWith('exports/'));

  const csvLines = (d: FunctionDeps, key: string) => {
    const bytes = d.files.objects.get(key);
    expect(bytes).toBeDefined();
    const text = new TextDecoder('utf-8').decode(bytes);
    return text.replace(/\n$/, '').split('\n');
  };

  const logCount = async (uid: string | null, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id IS NOT DISTINCT FROM $1::uuid AND flow = 'FLOW_6' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e6-02-ep-a@example.com');
    userB = await db.createUser('e6-02-ep-b@example.com');

    pA1 = await register(userA, {
      brand: 'Bosch',
      model: 'WAN28',
      serial_number: 'SN1',
      store_name: 'MediaMarkt',
      purchase_date: '2026-01-31',
      commercial_period_months: 36,
      receipt_path: `${userA}/a1.jpg`,
    });
    await addRepair(userA, pA1, { repair_date: '2026-03-10', description: 'Pump', cost: 100.5 });
    await addRepair(userA, pA1, { repair_date: '2026-05-20', cost: 50 });
    await addRepair(userA, pA1, { repair_date: '2026-04-01', description: 'Check' });

    pA2 = await register(userA, {
      brand: 'Samsung',
      model: 'QE55',
      purchase_date: '2025-08-31',
      receipt_path: `${userA}/a2.jpg`,
    });

    pA3 = await register(userA, {
      brand: '=HYPERLINK("x")',
      model: 'TV, 55"',
      store_name: '+48 Shop',
      purchase_date: '2024-02-29',
      commercial_period_months: 12,
      receipt_path: `${userA}/a3.jpg`,
    });
    await addRepair(userA, pA3, { repair_date: '2025-01-10', cost: 0.1 });
    await addRepair(userA, pA3, { repair_date: '2025-02-10', cost: 0.2 });

    pB1 = await register(userB, {
      brand: 'Sony',
      model: 'Bravia',
      purchase_date: '2026-02-01',
      receipt_path: `${userB}/b1.jpg`,
    });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(() => {
    deps = createFunctionDeps(db, { as: userA });
    deps.clock.set(NOW);
  });

  describe('happy path', () => {
    it('uploads a CSV to exports/<userId>/<unixSeconds>-<uuid>.csv and returns a 24 h signed link', async () => {
      const { status, json } = await call({ product_ids: [pA1], format: 'csv' });

      expect(status).toBe(200);
      expect(json).toMatchObject({ ok: true, download_url: expect.any(String), expires_at: expect.any(String) });

      const keys = exportKeys();
      expect(keys).toHaveLength(1);
      const unix = Math.floor(Date.parse(NOW) / 1000);
      expect(keys[0]).toMatch(new RegExp(`^exports/${userA}/${unix}-${UUID}\\.csv$`));
      const path = keys[0].slice('exports/'.length);

      expect(deps.files.signed).toEqual(
        expect.arrayContaining([{ bucket: 'exports', path, ttlSeconds: DAY_S }]),
      );
      expect(json.download_url).toBe(link('exports', path));

      expect(json.expires_at).toMatch(/Z$/);
      expect(Date.parse(json.expires_at)).toBe(Date.parse(NOW) + DAY_S * 1000);
    });

    it('writes CSV columns from specs/07 with derived warranty and repair values', async () => {
      const { json } = await call({ product_ids: [pA1], format: 'csv' });
      expect(json).toMatchObject({ ok: true });

      const lines = csvLines(deps, exportKeys()[0]);
      expect(lines[0]).toBe(HEADER);
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe(
        `Bosch,WAN28,SN1,MediaMarkt,2026-01-31,2028-01-31,2029-01-31,2026-05-20,3,150.50,${link('receipts', `${userA}/a1.jpg`)}`,
      );
    });

    it('signs receipt links in the receipts bucket for 24 h', async () => {
      await call({ product_ids: [pA1, pA2], format: 'csv' });
      expect(deps.files.signed).toEqual(
        expect.arrayContaining([
          { bucket: 'receipts', path: `${userA}/a1.jpg`, ttlSeconds: DAY_S },
          { bucket: 'receipts', path: `${userA}/a2.jpg`, ttlSeconds: DAY_S },
        ]),
      );
    });

    it('writes empty cells for missing optional values and 0.00 without repairs', async () => {
      await call({ product_ids: [pA2], format: 'csv' });
      const lines = csvLines(deps, exportKeys()[0]);
      expect(lines[1]).toBe(`Samsung,QE55,,,2025-08-31,2027-08-31,,,0,0.00,${link('receipts', `${userA}/a2.jpg`)}`);
    });

    it('writes rows in product_ids order after deduplication', async () => {
      await call({ product_ids: [pA2, pA1, pA2], format: 'csv' });
      const lines = csvLines(deps, exportKeys()[0]);
      expect(lines).toHaveLength(3);
      expect(lines[1].startsWith('Samsung,QE55,')).toBe(true);
      expect(lines[2].startsWith('Bosch,WAN28,')).toBe(true);
    });

    it('applies CSV safety and quoting, leap-day clamping and two-decimal totals', async () => {
      await call({ product_ids: [pA3], format: 'csv' });
      const lines = csvLines(deps, exportKeys()[0]);
      expect(lines[1]).toBe(
        `"'=HYPERLINK(""x"")","TV, 55""",,'+48 Shop,2024-02-29,2026-02-28,2025-02-28,2025-02-10,2,0.30,${link('receipts', `${userA}/a3.jpg`)}`,
      );
    });

    it('uses the injected clock for the file name and expiry', async () => {
      deps.clock.set('2026-07-01T08:30:15Z');
      const { json } = await call({ product_ids: [pA1], format: 'csv' });
      expect(json).toMatchObject({ ok: true });
      const unix = Math.floor(Date.parse('2026-07-01T08:30:15Z') / 1000);
      expect(exportKeys()[0]).toMatch(new RegExp(`^exports/${userA}/${unix}-${UUID}\\.csv$`));
      expect(Date.parse(json.expires_at)).toBe(Date.parse('2026-07-01T08:30:15Z') + DAY_S * 1000);
    });

    it('creates a distinct file for each export', async () => {
      await call({ product_ids: [pA1], format: 'csv' });
      await call({ product_ids: [pA1], format: 'csv' });
      const keys = exportKeys();
      expect(keys).toHaveLength(2);
      expect(keys[0]).not.toBe(keys[1]);
    });
  });

  describe('authentication', () => {
    it('returns UNAUTHENTICATED without a user and uploads nothing', async () => {
      const anon = createFunctionDeps(db);
      const { json } = await call({ product_ids: [pA1], format: 'csv' }, anon);
      expect(json).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(exportKeys(anon)).toHaveLength(0);
      expect(anon.files.signed).toHaveLength(0);
    });
  });

  describe('format validation', () => {
    it.each([['xlsx'], ['pdfx'],[''], [null], [1]])('rejects format %j', async (format) => {
      const { json } = await call({ product_ids: [pA1], format });
      expect(json).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(exportKeys()).toHaveLength(0);
    });

    it('rejects a missing format', async () => {
      const { json } = await call({ product_ids: [pA1] });
      expect(json).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(exportKeys()).toHaveLength(0);
    });
  });

  describe('errors from get_export_data', () => {
    it('empty list returns EXPORT_EMPTY, logs it and uploads nothing', async () => {
      const before = await logCount(userA, 'EXPORT_EMPTY');
      const { json } = await call({ product_ids: [], format: 'csv' });
      expect(json).toMatchObject({ ok: false, code: 'EXPORT_EMPTY' });
      expect(json.download_url).toBeUndefined();
      expect(exportKeys()).toHaveLength(0);
      expect(await logCount(userA, 'EXPORT_EMPTY')).toBeGreaterThanOrEqual(before + 1);
    });

    it("another user's product returns PRODUCT_NOT_FOUND and uploads nothing", async () => {
      const { json } = await call({ product_ids: [pA1, pB1], format: 'csv' });
      expect(json).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(exportKeys()).toHaveLength(0);
      expect(deps.files.signed).toHaveLength(0);
    });

    it('nonexistent product returns PRODUCT_NOT_FOUND', async () => {
      const { json } = await call({ product_ids: [987654321], format: 'csv' });
      expect(json).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(exportKeys()).toHaveLength(0);
    });

    it('invalid ids return VALIDATION_ERROR', async () => {
      const { json } = await call({ product_ids: [pA1, -3], format: 'csv' });
      expect(json).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(exportKeys()).toHaveLength(0);
    });

    it('more than 500 ids return VALIDATION_ERROR', async () => {
      const ids = Array.from({ length: 501 }, (_, i) => 2_000_000 + i);
      const { json } = await call({ product_ids: ids, format: 'csv' });
      expect(json).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(exportKeys()).toHaveLength(0);
    });
  });

  describe('storage errors', () => {
    it('upload failure returns STORAGE_ERROR and logs FLOW_6 STORAGE_ERROR', async () => {
      const before = await logCount(userA, 'STORAGE_ERROR');
      deps.files.failNext('upload');
      const { json } = await call({ product_ids: [pA1], format: 'csv' });
      expect(json).toMatchObject({ ok: false, code: 'STORAGE_ERROR' });
      expect(json.download_url).toBeUndefined();
      expect(exportKeys()).toHaveLength(0);
      expect(await logCount(userA, 'STORAGE_ERROR')).toBe(before + 1);
    });

    it('signed URL failure returns STORAGE_ERROR and logs it', async () => {
      const before = await logCount(userA, 'STORAGE_ERROR');
      deps.files.failNext('signedUrl');
      const { json } = await call({ product_ids: [pA1], format: 'csv' });
      expect(json).toMatchObject({ ok: false, code: 'STORAGE_ERROR' });
      expect(json.download_url).toBeUndefined();
      expect(await logCount(userA, 'STORAGE_ERROR')).toBe(before + 1);
    });

    it('a retry after a storage failure succeeds', async () => {
      deps.files.failNext('upload');
      const first = await call({ product_ids: [pA1], format: 'csv' });
      expect(first.json).toMatchObject({ ok: false, code: 'STORAGE_ERROR' });
      const second = await call({ product_ids: [pA1], format: 'csv' });
      expect(second.json).toMatchObject({ ok: true, download_url: expect.any(String) });
      expect(exportKeys()).toHaveLength(1);
    });
  });
});
