import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFunctionDeps, createTestDb, extractPdfText } from '../support';
import type { FunctionDeps } from '../support';
import { handle } from '../../functions/export-products/handler.ts';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Deps = FunctionDeps & { pdfFont?: Uint8Array };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const URL_ = 'http://functions.test/functions/v1/export-products';
const NOW = '2026-06-15T10:00:00Z';
const DAY_S = 86400;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const post = (body: unknown) =>
  new Request(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const link = (bucket: string, path: string) => `https://fake.storage.test/${bucket}/${path}?ttl=${DAY_S}`;
// PDF text extraction may split or wrap lines; compare without whitespace.
const squash = (s: string) => s.replace(/\s+/g, '');

describe('E6-03 export-products PDF', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let pActive: number;
  let pExpired: number;
  let pLeap: number;
  let pPolish: number;
  let pB: number;
  let deps: Deps;

  const register = async (uid: string, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('register_product', { p, p_now: NOW });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const addRepair = async (uid: string, productId: number, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('add_repair', { p_product_id: productId, p, p_now: NOW });
    expect(res).toMatchObject({ ok: true });
  };

  const call = async (body: unknown, d: Deps = deps) => {
    const res = await handle(post(body), d);
    const json = (await res.json()) as Record<string, any>;
    return { status: res.status, json };
  };

  const exportKeys = (d: Deps = deps) => [...d.files.objects.keys()].filter((k) => k.startsWith('exports/'));

  const exportPdf = async (ids: number[]) => {
    const { status, json } = await call({ product_ids: ids, format: 'pdf' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, download_url: expect.any(String) });
    const keys = exportKeys();
    expect(keys).toHaveLength(1);
    const bytes = deps.files.objects.get(keys[0])!;
    const text = await extractPdfText(bytes);
    return { json, key: keys[0], bytes, text, flat: squash(text) };
  };

  const logCount = async (uid: string, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id = $1::uuid AND flow = 'FLOW_6' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e6-03-a@example.com');
    userB = await db.createUser('e6-03-b@example.com');

    pActive = await register(userA, {
      brand: 'Bosch',
      model: 'WAN28',
      serial_number: 'SN-BOSCH-1',
      store_name: 'MediaMarkt',
      purchase_date: '2026-01-31',
      commercial_period_months: 36,
      receipt_path: `${userA}/active.jpg`,
    });
    await addRepair(userA, pActive, {
      repair_date: '2026-03-10',
      description: 'Pump',
      cost: 100.5,
      service_center: 'FixIt',
    });
    await addRepair(userA, pActive, {
      repair_date: '2026-05-20',
      description: 'Door seal',
      cost: 20,
      service_center: 'QuickFix',
    });

    pExpired = await register(userA, {
      brand: 'Philips',
      model: 'HD9200',
      purchase_date: '2023-03-15',
      commercial_period_months: 12,
      receipt_path: `${userA}/expired.jpg`,
    });

    pLeap = await register(userA, {
      brand: 'Samsung',
      model: 'QE55',
      purchase_date: '2024-02-29',
      receipt_path: `${userA}/leap.jpg`,
    });

    pPolish = await register(userA, {
      brand: 'Żubrówka',
      model: 'Łódź ąęśćźńó',
      serial_number: 'ŻÓŁW-1',
      store_name: 'Sklep Ósemka',
      purchase_date: '2026-02-10',
      receipt_path: `${userA}/polish.jpg`,
    });
    await addRepair(userA, pPolish, {
      repair_date: '2026-04-02',
      description: 'Wymiana łożyska',
      cost: 35,
      service_center: 'Serwis Gdańsk',
    });

    pB = await register(userB, {
      brand: 'Sony',
      model: 'Bravia',
      purchase_date: '2026-02-01',
      receipt_path: `${userB}/b.jpg`,
    });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(() => {
    deps = createFunctionDeps(db, { as: userA }) as Deps;
    deps.clock.set(NOW);
  });

  describe('extractPdfText helper', () => {
    it('is exported from tests/support', () => {
      expect(typeof extractPdfText).toBe('function');
    });
  });

  describe('file and response', () => {
    it('uploads a real PDF to exports/<userId>/<unixSeconds>-<uuid>.pdf and returns a 24 h link', async () => {
      const { json, key, bytes } = await exportPdf([pActive]);

      const unix = Math.floor(Date.parse(NOW) / 1000);
      expect(key).toMatch(new RegExp(`^exports/${userA}/${unix}-${UUID}\\.pdf$`));
      expect(new TextDecoder('latin1').decode(bytes.slice(0, 5))).toBe('%PDF-');

      const path = key.slice('exports/'.length);
      const stored = await deps.files.download('exports', path);
      expect(stored?.contentType).toBe('application/pdf');

      expect(deps.files.signed).toEqual(expect.arrayContaining([{ bucket: 'exports', path, ttlSeconds: DAY_S }]));
      expect(json.download_url).toBe(link('exports', path));
      expect(json.expires_at).toMatch(/Z$/);
      expect(Date.parse(json.expires_at)).toBe(Date.parse(NOW) + DAY_S * 1000);
    });

    it('creates a distinct file for each export', async () => {
      await call({ product_ids: [pActive], format: 'pdf' });
      await call({ product_ids: [pActive], format: 'pdf' });
      const keys = exportKeys();
      expect(keys).toHaveLength(2);
      expect(keys[0]).not.toBe(keys[1]);
      for (const k of keys) expect(k.endsWith('.pdf')).toBe(true);
    });
  });

  describe('document content', () => {
    it('has a product section with header, fields, active warranties, repairs and receipt link', async () => {
      const { flat } = await exportPdf([pActive]);

      expect(flat).toContain(squash('Bosch WAN28'));
      expect(flat).toContain('SN-BOSCH-1');
      expect(flat).toContain('MediaMarkt');
      expect(flat).toContain('2026-01-31');

      expect(flat).toContain(squash('Commercial warranty: active, expires 2029-01-31'));
      expect(flat).toContain(squash('Statutory warranty: active, expires 2028-01-31'));

      expect(flat).toContain('Repairs:');
      expect(flat).toMatch(/2026-03-10\|Pump\|100[.,]50?[^|]*\|FixIt/);
      expect(flat).toMatch(/2026-05-20\|Doorseal\|20([.,]00?)?[^|]*\|QuickFix/);
      expect(flat).not.toContain('Norepairs');

      expect(flat).toContain(squash(`Receipt: ${link('receipts', `${userA}/active.jpg`)}`));
      expect(deps.files.signed).toEqual(
        expect.arrayContaining([{ bucket: 'receipts', path: `${userA}/active.jpg`, ttlSeconds: DAY_S }]),
      );
    });

    it('shows expired warranties and "No repairs"', async () => {
      const { flat } = await exportPdf([pExpired]);
      expect(flat).toContain(squash('Philips HD9200'));
      expect(flat).toContain(squash('Commercial warranty: expired, expires 2024-03-15'));
      expect(flat).toContain(squash('Statutory warranty: expired, expires 2025-03-15'));
      expect(flat).toContain(squash('No repairs'));
    });

    it('shows "No commercial warranty" and leap-day clamped statutory expiry', async () => {
      const { flat } = await exportPdf([pLeap]);
      expect(flat).toContain(squash('Samsung QE55'));
      expect(flat).toContain(squash('No commercial warranty'));
      expect(flat).toContain(squash('Statutory warranty: expired, expires 2026-02-28'));
      expect(flat).not.toContain(squash('Commercial warranty:'));
      expect(flat).toContain(squash(`Receipt: ${link('receipts', `${userA}/leap.jpg`)}`));
    });

    it('renders Polish characters with the embedded font', async () => {
      const { flat } = await exportPdf([pPolish]);
      expect(flat).toContain(squash('Żubrówka Łódź ąęśćźńó'));
      expect(flat).toContain('ŻÓŁW-1');
      expect(flat).toContain(squash('Sklep Ósemka'));
      expect(flat).toMatch(/2026-04-02\|Wymianałożyska\|35([.,]00?)?[^|]*\|SerwisGdańsk/);
    });

    it('has one section per product in product_ids order after deduplication', async () => {
      const { flat } = await exportPdf([pLeap, pActive, pLeap, pExpired]);
      const iLeap = flat.indexOf(squash('Samsung QE55'));
      const iActive = flat.indexOf(squash('Bosch WAN28'));
      const iExpired = flat.indexOf(squash('Philips HD9200'));
      expect(iLeap).toBeGreaterThanOrEqual(0);
      expect(iActive).toBeGreaterThan(iLeap);
      expect(iExpired).toBeGreaterThan(iActive);
      expect(flat.split(squash('Samsung QE55')).length - 1).toBe(1);
    });
  });

  describe('errors', () => {
    it('returns UNAUTHENTICATED without a user', async () => {
      const anon = createFunctionDeps(db) as Deps;
      const { json } = await call({ product_ids: [pActive], format: 'pdf' }, anon);
      expect(json).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(exportKeys(anon)).toHaveLength(0);
    });

    it('empty list returns EXPORT_EMPTY and creates no file', async () => {
      const before = await logCount(userA, 'EXPORT_EMPTY');
      const { json } = await call({ product_ids: [], format: 'pdf' });
      expect(json).toMatchObject({ ok: false, code: 'EXPORT_EMPTY' });
      expect(exportKeys()).toHaveLength(0);
      expect(await logCount(userA, 'EXPORT_EMPTY')).toBeGreaterThanOrEqual(before + 1);
    });

    it("another user's product returns PRODUCT_NOT_FOUND and creates no file", async () => {
      const { json } = await call({ product_ids: [pActive, pB], format: 'pdf' });
      expect(json).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(exportKeys()).toHaveLength(0);
      expect(deps.files.signed).toHaveLength(0);
    });

    it('PDF generation failure (unusable font) returns EXPORT_GENERATION_FAILED and logs FLOW_6', async () => {
      const before = await logCount(userA, 'EXPORT_GENERATION_FAILED');
      deps.pdfFont = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
      const { json } = await call({ product_ids: [pActive], format: 'pdf' });
      expect(json).toMatchObject({ ok: false, code: 'EXPORT_GENERATION_FAILED' });
      expect(json.download_url).toBeUndefined();
      expect(exportKeys()).toHaveLength(0);
      expect(deps.files.signed.filter((s) => s.bucket === 'exports')).toHaveLength(0);
      expect(await logCount(userA, 'EXPORT_GENERATION_FAILED')).toBe(before + 1);
    });

    it('a retry with a valid font after a generation failure succeeds', async () => {
      const good = deps.pdfFont;
      deps.pdfFont = new Uint8Array([0, 0, 0, 0]);
      const first = await call({ product_ids: [pActive], format: 'pdf' });
      expect(first.json).toMatchObject({ ok: false, code: 'EXPORT_GENERATION_FAILED' });
      deps.pdfFont = good;
      const second = await call({ product_ids: [pActive], format: 'pdf' });
      expect(second.json).toMatchObject({ ok: true, download_url: expect.any(String) });
      expect(exportKeys()).toHaveLength(1);
    });

    it('upload failure returns STORAGE_ERROR and logs it', async () => {
      const before = await logCount(userA, 'STORAGE_ERROR');
      deps.files.failNext('upload');
      const { json } = await call({ product_ids: [pActive], format: 'pdf' });
      expect(json).toMatchObject({ ok: false, code: 'STORAGE_ERROR' });
      expect(exportKeys()).toHaveLength(0);
      expect(await logCount(userA, 'STORAGE_ERROR')).toBe(before + 1);
    });

    it('CSV export still works alongside PDF', async () => {
      const { json } = await call({ product_ids: [pActive], format: 'csv' });
      expect(json).toMatchObject({ ok: true });
      expect(exportKeys()[0]).toMatch(/\.csv$/);
    });
  });
});
