import { describe, it, expect, afterEach } from 'vitest';
import {
  createTestApp,
  createTestDb,
  faultyDb,
  heicBuffer,
  jpegBuffer,
  multipart,
  pngBuffer,
} from '../../src/testing/index.js';
import { runMigrations } from '../../src/db/migrate.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;
type FileField = { filename: string; contentType: string; data: Buffer };

let current: TestApp | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

async function setup(opts: Parameters<typeof createTestApp>[0] = {}): Promise<TestApp> {
  current = await createTestApp(opts);
  return current;
}

const validFields = (): Record<string, string> => ({
  brand: 'Bosch',
  model: 'Serie 4',
  serial_number: 'SN-123',
  store_name: 'MediaMarkt',
  purchase_date: '2026-06-01',
});

const jpegReceipt = (data: Buffer = jpegBuffer()): FileField => ({
  filename: 'receipt.jpg',
  contentType: 'image/jpeg',
  data,
});

async function postProduct(
  t: TestApp,
  fields: Record<string, string>,
  files: Record<string, FileField> = { receipt: jpegReceipt() },
  email?: string,
) {
  const mp = multipart(fields, files);
  return t.app.inject({
    method: 'POST',
    url: '/products',
    payload: mp.payload,
    headers: { ...t.headers(email), ...mp.headers },
  });
}

const productRows = async (t: TestApp) =>
  (await t.db.query('SELECT * FROM products ORDER BY product_id')).rows;

const errorLogs = async (t: TestApp) =>
  (await t.db.query('SELECT user_id, flow, error_code, context FROM error_logs ORDER BY error_id')).rows;

const userId = async (t: TestApp, email = 'user@example.com') =>
  (await t.db.query('SELECT user_id FROM users WHERE email = $1', [email])).rows[0]?.user_id;

describe('migration 0002_products', () => {
  it('creates the products table with a required receipt_image_url', async () => {
    const db = await createTestDb({ until: '0002' });
    try {
      const cols = (
        await db.query(
          `SELECT column_name, is_nullable FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'products'`,
        )
      ).rows as { column_name: string; is_nullable: string }[];
      const byName = Object.fromEntries(cols.map((c) => [c.column_name, c.is_nullable]));
      expect(byName).toMatchObject({
        product_id: 'NO',
        user_id: 'NO',
        brand: 'NO',
        model: 'NO',
        serial_number: 'YES',
        store_name: 'YES',
        purchase_date: 'NO',
        receipt_image_url: 'NO',
      });
      expect(Object.keys(byName)).toContain('created_at');
      const applied = (await db.query('SELECT version FROM schema_migrations')).rows.map(
        (r: { version: string }) => r.version,
      );
      expect(applied.some((v) => v.startsWith('0002'))).toBe(true);
      expect(await runMigrations(db, { until: '0002' })).toEqual([]);
    } finally {
      await (db as unknown as { close(): Promise<void> }).close();
    }
  });
});

describe('POST /products happy path', () => {
  it('returns 201 with product_id and stores the trimmed product with the uploaded receipt', async () => {
    const t = await setup();
    const res = await postProduct(t, {
      brand: '  Bosch  ',
      model: ' Serie 4 ',
      serial_number: ' SN-123 ',
      store_name: '  MediaMarkt ',
      purchase_date: '2026-06-01',
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body).toMatchObject({ product_id: expect.any(Number) });

    const rows = await productRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      product_id: body.product_id,
      user_id: await userId(t),
      brand: 'Bosch',
      model: 'Serie 4',
      serial_number: 'SN-123',
      store_name: 'MediaMarkt',
      purchase_date: '2026-06-01',
    });

    const urls = [...t.fakes.storage.objects.keys()];
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^fake:\/\/receipts\/[0-9a-f-]{36}\.jpg$/);
    expect(rows[0].receipt_image_url).toBe(urls[0]);
    expect(t.fakes.storage.objects.get(urls[0])!.equals(jpegBuffer())).toBe(true);
  });

  it('stores absent or empty optional fields as null', async () => {
    const t = await setup();
    const a = await postProduct(t, { brand: 'Sony', model: 'WH-1000', purchase_date: '2026-06-01' });
    const b = await postProduct(t, {
      brand: 'Sony',
      model: 'WH-2000',
      serial_number: '',
      store_name: '   ',
      purchase_date: '2026-06-01',
    });
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    const rows = await productRows(t);
    for (const id of [a.json().product_id, b.json().product_id]) {
      expect(rows.find((r: { product_id: number }) => r.product_id === id)).toMatchObject({
        serial_number: null,
        store_name: null,
      });
    }
  });

  it('detects the receipt type from bytes and ignores the declared content-type', async () => {
    const t = await setup();
    const png = await postProduct(t, validFields(), {
      receipt: { filename: 'r.jpg', contentType: 'image/jpeg', data: pngBuffer() },
    });
    const heic = await postProduct(t, validFields(), {
      receipt: { filename: 'r.bin', contentType: 'application/octet-stream', data: heicBuffer() },
    });
    expect(png.statusCode).toBe(201);
    expect(heic.statusCode).toBe(201);
    const rows = await productRows(t);
    const pngUrl = rows.find((r: { product_id: number }) => r.product_id === png.json().product_id).receipt_image_url;
    const heicUrl = rows.find((r: { product_id: number }) => r.product_id === heic.json().product_id).receipt_image_url;
    expect(pngUrl).toMatch(/^fake:\/\/receipts\/[0-9a-f-]{36}\.png$/);
    expect(heicUrl).toMatch(/^fake:\/\/receipts\/[0-9a-f-]{36}\.heic$/);
    expect(t.fakes.storage.types.get(pngUrl)).toBe('image/png');
    expect(t.fakes.storage.types.get(heicUrl)).toBe('image/heic');
  });

  it('accepts a receipt of exactly 10 MB', async () => {
    const t = await setup();
    const res = await postProduct(t, validFields(), { receipt: jpegReceipt(jpegBuffer(10_485_760)) });
    expect(res.statusCode).toBe(201);
    const url = (await productRows(t))[0].receipt_image_url;
    expect(t.fakes.storage.objects.get(url)!.length).toBe(10_485_760);
  });

  it('assigns each product to the authenticated user and gives distinct ids', async () => {
    const t = await setup();
    const a = await postProduct(t, validFields(), undefined, 'alice@example.com');
    const b = await postProduct(t, validFields(), undefined, 'bob@example.com');
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(201);
    expect(a.json().product_id).not.toBe(b.json().product_id);
    const rows = await productRows(t);
    expect(rows.find((r: { product_id: number }) => r.product_id === a.json().product_id).user_id).toBe(
      await userId(t, 'alice@example.com'),
    );
    expect(rows.find((r: { product_id: number }) => r.product_id === b.json().product_id).user_id).toBe(
      await userId(t, 'bob@example.com'),
    );
    expect(new Set(t.fakes.storage.objects.keys()).size).toBe(2);
  });

  it('requires authentication', async () => {
    const t = await setup();
    const mp = multipart(validFields(), { receipt: jpegReceipt() });
    const res = await t.app.inject({ method: 'POST', url: '/products', payload: mp.payload, headers: mp.headers });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await productRows(t)).toHaveLength(0);
    expect(t.fakes.storage.objects.size).toBe(0);
  });
});

describe('POST /products failures', () => {
  it('returns 502 UPLOAD_FAILED when storage.put fails, saves nothing and logs FLOW_1', async () => {
    const t = await setup();
    t.fakes.storage.failNext('put');
    const res = await postProduct(t, validFields());
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ code: 'UPLOAD_FAILED' });
    expect(await productRows(t)).toHaveLength(0);
    expect(t.fakes.storage.objects.size).toBe(0);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flow: 'FLOW_1', error_code: 'UPLOAD_FAILED', user_id: await userId(t) }),
      ]),
    );
  });

  it('returns 500 TRANSACTION_FAILED, rolls back and deletes the uploaded receipt when the insert fails', async () => {
    const t = await setup({ wrapDb: (db) => faultyDb(db, { failOn: /insert\s+into\s+products/i }) });
    const res = await postProduct(t, validFields());
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'TRANSACTION_FAILED' });
    expect(await productRows(t)).toHaveLength(0);
    expect(t.fakes.storage.objects.size).toBe(0);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flow: 'FLOW_1', error_code: 'TRANSACTION_FAILED', user_id: await userId(t) }),
      ]),
    );
  });

  it('works again after a transient transaction failure', async () => {
    const t = await setup({ wrapDb: (db) => faultyDb(db, { failOn: /insert\s+into\s+products/i, times: 1 }) });
    const first = await postProduct(t, validFields());
    expect(first.statusCode).toBe(500);
    const second = await postProduct(t, validFields());
    expect(second.statusCode).toBe(201);
    const rows = await productRows(t);
    expect(rows).toHaveLength(1);
    expect([...t.fakes.storage.objects.keys()]).toEqual([rows[0].receipt_image_url]);
  });
});
