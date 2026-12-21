import { describe, it, expect, afterEach, vi } from 'vitest';
import { createTestApp, faultyDb, jpegBuffer, multipart } from '../../src/testing/index.js';
import type { Db } from '../../src/ports.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

let current: TestApp | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await current?.close();
  current = undefined;
});

async function setup(opts: Parameters<typeof createTestApp>[0] = {}): Promise<TestApp> {
  current = await createTestApp(opts);
  return current;
}

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

async function createProduct(t: TestApp, email?: string, brand = 'Bosch'): Promise<number> {
  const mp = multipart(
    { brand, model: 'Serie 4', serial_number: 'SN-1', store_name: 'MediaMarkt', purchase_date: '2026-06-01' },
    { receipt: { filename: 'receipt.jpg', contentType: 'image/jpeg', data: jpegBuffer() } },
  );
  const res = await t.app.inject({
    method: 'POST',
    url: '/products',
    payload: mp.payload,
    headers: { ...t.headers(email), ...mp.headers },
  });
  expect(res.statusCode).toBe(201);
  return res.json().product_id;
}

const del = (t: TestApp, id: number | string, email?: string) =>
  t.app.inject({ method: 'DELETE', url: `/products/${id}`, headers: t.headers(email) });

const productRow = async (t: TestApp, id: number) =>
  (await t.db.query('SELECT product_id, receipt_image_url FROM products WHERE product_id = $1', [id])).rows[0];

const errorLogs = async (t: TestApp) =>
  (await t.db.query('SELECT user_id, flow, error_code FROM error_logs ORDER BY error_id')).rows;

const userId = async (t: TestApp, email: string) =>
  (await t.db.query('SELECT user_id FROM users WHERE email = $1', [email])).rows[0]?.user_id;

function switchable(failOn: RegExp) {
  const state = { broken: false };
  const wrapDb = (db: Db): Db => {
    const faulty = faultyDb(db, { failOn });
    return {
      query: (sql, params) => (state.broken ? faulty : db).query(sql, params),
      transaction: (fn) => (state.broken ? faulty : db).transaction(fn),
    };
  };
  return { state, wrapDb };
}

describe('DELETE /products/:id happy path', () => {
  it('returns 204 with empty body, removes the product and its receipt file', async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    const url = (await productRow(t, id)).receipt_image_url as string;
    expect(t.fakes.storage.objects.has(url)).toBe(true);

    const res = await del(t, id, ALICE);
    expect(res.statusCode).toBe(204);
    expect(res.body).toBe('');

    expect(await productRow(t, id)).toBeUndefined();
    expect(t.fakes.storage.objects.has(url)).toBe(false);
  });

  it('deletes the receipt file exactly once, with the stored URL', async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    const url = (await productRow(t, id)).receipt_image_url as string;
    const spy = vi.spyOn(t.fakes.storage, 'delete');

    expect((await del(t, id, ALICE)).statusCode).toBe(204);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe(url);
  });

  it('product disappears from GET /products and GET /products/:id', async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    expect((await del(t, id, ALICE)).statusCode).toBe(204);

    const one = await t.app.inject({ method: 'GET', url: `/products/${id}`, headers: t.headers(ALICE) });
    expect(one.statusCode).toBe(404);
    expect(one.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });

    const list = await t.app.inject({ method: 'GET', url: '/products', headers: t.headers(ALICE) });
    expect(list.statusCode).toBe(200);
    const body = list.json();
    const items: { product_id: number }[] = Array.isArray(body) ? body : (body.items ?? body.products ?? []);
    expect(items.map((p) => p.product_id)).not.toContain(id);
  });

  it('leaves other products and their files untouched', async () => {
    const t = await setup();
    const a = await createProduct(t, ALICE, 'Bosch');
    const b = await createProduct(t, ALICE, 'Siemens');
    const c = await createProduct(t, BOB, 'Miele');
    const urlB = (await productRow(t, b)).receipt_image_url as string;
    const urlC = (await productRow(t, c)).receipt_image_url as string;

    expect((await del(t, a, ALICE)).statusCode).toBe(204);

    expect(await productRow(t, b)).toBeDefined();
    expect(await productRow(t, c)).toBeDefined();
    expect(t.fakes.storage.objects.has(urlB)).toBe(true);
    expect(t.fakes.storage.objects.has(urlC)).toBe(true);
  });

  it('does not write error logs on success', async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    expect((await del(t, id, ALICE)).statusCode).toBe(204);
    expect((await errorLogs(t)).filter((l) => l.flow === 'FLOW_8')).toEqual([]);
  });

  it('a second delete of the same product returns 404 PRODUCT_NOT_FOUND', async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    expect((await del(t, id, ALICE)).statusCode).toBe(204);

    const spy = vi.spyOn(t.fakes.storage, 'delete');
    const res = await del(t, id, ALICE);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('DELETE /products/:id receipt deletion failure', () => {
  it('still returns 204, deletes the product and logs RECEIPT_DELETE_FAILED under FLOW_8', async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    t.fakes.storage.failNext('delete');

    const res = await del(t, id, ALICE);
    expect(res.statusCode).toBe(204);
    expect(await productRow(t, id)).toBeUndefined();

    const alice = await userId(t, ALICE);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flow: 'FLOW_8', error_code: 'RECEIPT_DELETE_FAILED', user_id: alice }),
      ]),
    );

    const again = await del(t, id, ALICE);
    expect(again.statusCode).toBe(404);
    expect(again.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
  });
});

describe('DELETE /products/:id not found and isolation', () => {
  it("returns 404 PRODUCT_NOT_FOUND for another user's product and keeps it and its file", async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    const url = (await productRow(t, id)).receipt_image_url as string;
    const spy = vi.spyOn(t.fakes.storage, 'delete');

    const res = await del(t, id, BOB);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });

    expect(await productRow(t, id)).toBeDefined();
    expect(t.fakes.storage.objects.has(url)).toBe(true);
    expect(spy).not.toHaveBeenCalled();

    const bob = await userId(t, BOB);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_8', error_code: 'PRODUCT_NOT_FOUND', user_id: bob })]),
    );
  });

  it('returns 404 PRODUCT_NOT_FOUND for a nonexistent product and logs FLOW_8', async () => {
    const t = await setup();
    const res = await del(t, 999999);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_8', error_code: 'PRODUCT_NOT_FOUND' })]),
    );
  });

  it.each(['abc', '0', '-1', '1.5', '99999999999999'])(
    'does not crash on an invalid or out-of-range id %s',
    async (raw) => {
      const t = await setup();
      const res = await del(t, raw);
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
      expect(['PRODUCT_NOT_FOUND', 'VALIDATION_ERROR']).toContain(res.json().code);
    },
  );

  it('requires authentication', async () => {
    const t = await setup();
    const id = await createProduct(t, ALICE);
    const res = await t.app.inject({ method: 'DELETE', url: `/products/${id}` });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await productRow(t, id)).toBeDefined();
  });
});

describe('DELETE /products/:id transaction failure', () => {
  it('returns 500 TRANSACTION_FAILED, keeps the product and file, logs FLOW_8', async () => {
    const { state, wrapDb } = switchable(/DELETE\s+FROM\s+"?products"?/i);
    const t = await setup({ wrapDb });
    const id = await createProduct(t, ALICE);
    const url = (await productRow(t, id)).receipt_image_url as string;
    const spy = vi.spyOn(t.fakes.storage, 'delete');

    state.broken = true;
    const res = await del(t, id, ALICE);
    state.broken = false;

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'TRANSACTION_FAILED' });
    expect(await productRow(t, id)).toBeDefined();
    expect(t.fakes.storage.objects.has(url)).toBe(true);
    expect(spy).not.toHaveBeenCalled();

    const alice = await userId(t, ALICE);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ flow: 'FLOW_8', error_code: 'TRANSACTION_FAILED', user_id: alice }),
      ]),
    );
  });

  it('succeeds on retry after a transient failure', async () => {
    const { state, wrapDb } = switchable(/DELETE\s+FROM\s+"?products"?/i);
    const t = await setup({ wrapDb });
    const id = await createProduct(t, ALICE);
    const url = (await productRow(t, id)).receipt_image_url as string;

    state.broken = true;
    expect((await del(t, id, ALICE)).statusCode).toBe(500);
    state.broken = false;

    expect((await del(t, id, ALICE)).statusCode).toBe(204);
    expect(await productRow(t, id)).toBeUndefined();
    expect(t.fakes.storage.objects.has(url)).toBe(false);
  });
});
