import { describe, it, expect, afterEach } from 'vitest';
import { createTestApp, faultyDb, jpegBuffer, multipart, pngBuffer } from '../../src/testing/index.js';
import type { Db } from '../../src/ports.js';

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

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

const jpegReceipt = (): FileField => ({ filename: 'receipt.jpg', contentType: 'image/jpeg', data: jpegBuffer() });

async function createProduct(
  t: TestApp,
  fields: Record<string, string>,
  email?: string,
  receipt: FileField = jpegReceipt(),
): Promise<number> {
  const mp = multipart(fields, { receipt });
  const res = await t.app.inject({
    method: 'POST',
    url: '/products',
    payload: mp.payload,
    headers: { ...t.headers(email), ...mp.headers },
  });
  expect(res.statusCode).toBe(201);
  const id = res.json().product_id;
  expect(typeof id).toBe('number');
  return id;
}

const get = (t: TestApp, url: string, email?: string) =>
  t.app.inject({ method: 'GET', url, headers: t.headers(email) });

const errorLogs = async (t: TestApp) =>
  (await t.db.query('SELECT user_id, flow, error_code FROM error_logs ORDER BY error_id')).rows;

const userId = async (t: TestApp, email: string) =>
  (await t.db.query('SELECT user_id FROM users WHERE email = $1', [email])).rows[0]?.user_id;

const receiptUrl = async (t: TestApp, productId: number): Promise<string> =>
  (await t.db.query('SELECT receipt_image_url FROM products WHERE product_id = $1', [productId])).rows[0]
    .receipt_image_url;

describe('GET /products', () => {
  it('returns an empty array for a user without products', async () => {
    const t = await setup();
    const res = await get(t, '/products');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });

  it('lists the products of the current user with basic fields', async () => {
    const t = await setup();
    const a = await createProduct(t, { brand: 'Bosch', model: 'Serie 4', purchase_date: '2026-06-01' });
    const b = await createProduct(t, {
      brand: 'Sony',
      model: 'WH-1000XM5',
      serial_number: 'SN-1',
      store_name: 'MediaMarkt',
      purchase_date: '2024-02-29',
    });

    const res = await get(t, '/products');
    expect(res.statusCode).toBe(200);
    const list = res.json();
    expect(Array.isArray(list)).toBe(true);
    expect(list).toHaveLength(2);
    expect(list).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ product_id: a, brand: 'Bosch', model: 'Serie 4', purchase_date: '2026-06-01' }),
        expect.objectContaining({ product_id: b, brand: 'Sony', model: 'WH-1000XM5', purchase_date: '2024-02-29' }),
      ]),
    );
  });

  it('returns only the products of the current user', async () => {
    const t = await setup();
    const aliceProduct = await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' }, ALICE);
    const bobProduct = await createProduct(t, { brand: 'Miele', model: 'B', purchase_date: '2026-05-02' }, BOB);

    const aliceList = (await get(t, '/products', ALICE)).json() as { product_id: number }[];
    const bobList = (await get(t, '/products', BOB)).json() as { product_id: number }[];

    expect(aliceList.map((p) => p.product_id)).toEqual([aliceProduct]);
    expect(bobList.map((p) => p.product_id)).toEqual([bobProduct]);

    const carolRes = await get(t, '/products', 'carol@example.com');
    expect(carolRes.statusCode).toBe(200);
    expect(carolRes.json()).toEqual([]);
  });

  it('returns dates as plain YYYY-MM-DD strings, including today+1 and a leap day', async () => {
    const t = await setup();
    await createProduct(t, { brand: 'X', model: 'Tomorrow', purchase_date: '2026-06-16' });
    await createProduct(t, { brand: 'X', model: 'Leap', purchase_date: '2024-02-29' });
    await createProduct(t, { brand: 'X', model: 'MonthEnd', purchase_date: '2026-01-31' });

    const list = (await get(t, '/products')).json() as { model: string; purchase_date: unknown }[];
    const byModel = Object.fromEntries(list.map((p) => [p.model, p.purchase_date]));
    expect(byModel).toMatchObject({ Tomorrow: '2026-06-16', Leap: '2024-02-29', MonthEnd: '2026-01-31' });
  });

  it('does not sign receipt URLs for the list', async () => {
    const t = await setup();
    await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' });
    t.fakes.storage.signed.length = 0;
    const res = await get(t, '/products');
    expect(res.statusCode).toBe(200);
    expect(t.fakes.storage.signed).toHaveLength(0);
  });

  it('requires authentication', async () => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url: '/products' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('returns 500 INTERNAL_ERROR and logs FLOW_3 when the database fails', async () => {
    let broken = false;
    const wrapDb = (db: Db): Db => {
      const faulty = faultyDb(db, { failOn: /products/i });
      return {
        query: (sql, params) => (broken ? faulty : db).query(sql, params),
        transaction: (fn) => (broken ? faulty : db).transaction(fn),
      };
    };
    const t = await setup({ wrapDb });
    await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' });
    broken = true;

    const res = await get(t, '/products');
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
    broken = false;

    const logs = await errorLogs(t);
    expect(logs).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_3', error_code: 'INTERNAL_ERROR' })]),
    );
  });
});

describe('GET /products/:id', () => {
  it('returns product fields and a receipt_url signed for 900 seconds', async () => {
    const t = await setup();
    const id = await createProduct(t, {
      brand: '  Bosch  ',
      model: 'Serie 4',
      serial_number: 'SN-123',
      store_name: 'MediaMarkt',
      purchase_date: '2026-06-01',
    });
    const stored = await receiptUrl(t, id);
    t.fakes.storage.signed.length = 0;

    const res = await get(t, `/products/${id}`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      product_id: id,
      brand: 'Bosch',
      model: 'Serie 4',
      serial_number: 'SN-123',
      store_name: 'MediaMarkt',
      purchase_date: '2026-06-01',
      receipt_url: `${stored}?ttl=900`,
    });
    expect(typeof body.created_at).toBe('string');
    expect(t.fakes.storage.signed).toEqual(
      expect.arrayContaining([expect.objectContaining({ url: stored, ttlSeconds: 900 })]),
    );
    expect(t.fakes.storage.signed.every((s) => s.ttlSeconds === 900)).toBe(true);
  });

  it('returns null for absent optional fields', async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'Bosch', model: 'Serie 4', purchase_date: '2026-06-15' });
    const res = await get(t, `/products/${id}`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      product_id: id,
      serial_number: null,
      store_name: null,
      purchase_date: '2026-06-15',
    });
  });

  it('keeps boundary purchase dates unchanged (leap day, month end, today+1)', async () => {
    const t = await setup();
    for (const date of ['2024-02-29', '2026-01-31', '2026-06-16']) {
      const id = await createProduct(t, { brand: 'X', model: date, purchase_date: date });
      const res = await get(t, `/products/${id}`);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ product_id: id, purchase_date: date });
    }
  });

  it('signs the receipt of a PNG product with its own object URL', async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'X', model: 'Y', purchase_date: '2026-06-01' }, undefined, {
      filename: 'r.png',
      contentType: 'image/png',
      data: pngBuffer(),
    });
    const stored = await receiptUrl(t, id);
    expect(stored).toMatch(/receipts\/.+\.png$/);
    const res = await get(t, `/products/${id}`);
    expect(res.json()).toMatchObject({ receipt_url: `${stored}?ttl=900` });
  });

  it("returns 404 PRODUCT_NOT_FOUND for another user's product and logs FLOW_3", async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' }, ALICE);
    await get(t, '/products', BOB);
    t.fakes.storage.signed.length = 0;

    const res = await get(t, `/products/${id}`, BOB);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(t.fakes.storage.signed).toHaveLength(0);

    const bobId = await userId(t, BOB);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ user_id: bobId, flow: 'FLOW_3', error_code: 'PRODUCT_NOT_FOUND' }),
      ]),
    );

    const owner = await get(t, `/products/${id}`, ALICE);
    expect(owner.statusCode).toBe(200);
    expect(owner.json()).toMatchObject({ product_id: id });
  });

  it('returns 404 PRODUCT_NOT_FOUND for a nonexistent product and logs FLOW_3', async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' });
    const res = await get(t, `/products/${id + 1000}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_3', error_code: 'PRODUCT_NOT_FOUND' })]),
    );
  });

  it('returns 404 PRODUCT_NOT_FOUND for a product deleted from the database', async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' });
    await t.db.query('DELETE FROM products WHERE product_id = $1', [id]);
    const res = await get(t, `/products/${id}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
  });

  it.each(['abc', '0', '-1', '1.5', '99999999999999'])(
    'does not crash on an invalid or out-of-range id %s',
    async (raw) => {
      const t = await setup();
      const res = await get(t, `/products/${raw}`);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(['PRODUCT_NOT_FOUND', 'VALIDATION_ERROR']).toContain(res.json().code);
    },
  );

  it('requires authentication', async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' });
    const res = await t.app.inject({ method: 'GET', url: `/products/${id}` });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('returns 500 and logs FLOW_3 when signing the receipt URL fails', async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' });
    t.fakes.storage.failNext('signedUrl');
    const res = await get(t, `/products/${id}`);
    expect(res.statusCode).toBe(500);
    expect(await errorLogs(t)).toEqual(expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_3' })]));

    const retry = await get(t, `/products/${id}`);
    expect(retry.statusCode).toBe(200);
  });

  it('returns 500 INTERNAL_ERROR and logs FLOW_3 when the database fails', async () => {
    let broken = false;
    const wrapDb = (db: Db): Db => {
      const faulty = faultyDb(db, { failOn: /products/i });
      return {
        query: (sql, params) => (broken ? faulty : db).query(sql, params),
        transaction: (fn) => (broken ? faulty : db).transaction(fn),
      };
    };
    const t = await setup({ wrapDb });
    const id = await createProduct(t, { brand: 'Bosch', model: 'A', purchase_date: '2026-05-01' });
    broken = true;
    const res = await get(t, `/products/${id}`);
    broken = false;
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_3', error_code: 'INTERNAL_ERROR' })]),
    );
  });
});
