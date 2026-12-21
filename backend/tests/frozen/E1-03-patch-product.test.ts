import { describe, it, expect, afterEach } from 'vitest';
import { createTestApp, faultyDb, jpegBuffer, multipart } from '../../src/testing/index.js';
import type { Db } from '../../src/ports.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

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

const baseFields = (): Record<string, string> => ({
  brand: 'Bosch',
  model: 'Serie 4',
  serial_number: 'SN-123',
  store_name: 'MediaMarkt',
  purchase_date: '2026-06-01',
});

async function createProduct(
  t: TestApp,
  fields: Record<string, string> = baseFields(),
  email?: string,
): Promise<number> {
  const mp = multipart(fields, {
    receipt: { filename: 'receipt.jpg', contentType: 'image/jpeg', data: jpegBuffer() },
  });
  const res = await t.app.inject({
    method: 'POST',
    url: '/products',
    payload: mp.payload,
    headers: { ...t.headers(email), ...mp.headers },
  });
  expect(res.statusCode).toBe(201);
  return res.json().product_id;
}

const patch = (t: TestApp, id: number | string, body: unknown, email?: string) =>
  t.app.inject({
    method: 'PATCH',
    url: `/products/${id}`,
    payload: body as object,
    headers: { ...t.headers(email), 'content-type': 'application/json' },
  });

const row = async (t: TestApp, id: number) =>
  (
    await t.db.query(
      'SELECT brand, model, serial_number, store_name, purchase_date, receipt_image_url, user_id FROM products WHERE product_id = $1',
      [id],
    )
  ).rows[0];

const errorLogs = async (t: TestApp) =>
  (await t.db.query('SELECT user_id, flow, error_code FROM error_logs ORDER BY error_id')).rows;

const userId = async (t: TestApp, email: string) =>
  (await t.db.query('SELECT user_id FROM users WHERE email = $1', [email])).rows[0]?.user_id;

const fieldNames = (body: { fields?: { field: string }[] }) => (body.fields ?? []).map((f) => f.field);

async function expectValidation(
  t: TestApp,
  id: number,
  body: unknown,
  field: string,
): Promise<void> {
  const before = await row(t, id);
  const res = await patch(t, id, body);
  expect(res.statusCode).toBe(400);
  const json = res.json();
  expect(json).toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(fieldNames(json)).toContain(field);
  expect(await row(t, id)).toEqual(before);
}

describe('PATCH /products/:id happy path', () => {
  it('updates the given fields and returns 200 {product, warranties}', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const stored = (await row(t, id)).receipt_image_url;

    const res = await patch(t, id, { brand: 'Siemens', model: 'iQ500', purchase_date: '2026-05-20' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.product).toMatchObject({
      product_id: id,
      brand: 'Siemens',
      model: 'iQ500',
      serial_number: 'SN-123',
      store_name: 'MediaMarkt',
      purchase_date: '2026-05-20',
      receipt_url: `${stored}?ttl=900`,
    });
    expect(typeof body.product.created_at).toBe('string');
    expect(Array.isArray(body.warranties)).toBe(true);

    expect(await row(t, id)).toMatchObject({
      brand: 'Siemens',
      model: 'iQ500',
      serial_number: 'SN-123',
      store_name: 'MediaMarkt',
      purchase_date: '2026-05-20',
      receipt_image_url: stored,
    });
  });

  it('persists changes visible in GET /products/:id', async () => {
    const t = await setup();
    const id = await createProduct(t);
    expect((await patch(t, id, { store_name: 'Euro RTV AGD' })).statusCode).toBe(200);

    const res = await t.app.inject({ method: 'GET', url: `/products/${id}`, headers: t.headers() });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      product_id: id,
      brand: 'Bosch',
      model: 'Serie 4',
      serial_number: 'SN-123',
      store_name: 'Euro RTV AGD',
      purchase_date: '2026-06-01',
    });
  });

  it('leaves missing fields unchanged', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const before = await row(t, id);
    const res = await patch(t, id, { serial_number: 'SN-999' });
    expect(res.statusCode).toBe(200);
    expect(await row(t, id)).toEqual({ ...before, serial_number: 'SN-999' });
  });

  it('returns 200 without changes for an empty body {}', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const before = await row(t, id);
    const res = await patch(t, id, {});
    expect(res.statusCode).toBe(200);
    expect(res.json().product).toMatchObject({
      product_id: id,
      brand: 'Bosch',
      model: 'Serie 4',
      serial_number: 'SN-123',
      store_name: 'MediaMarkt',
      purchase_date: '2026-06-01',
    });
    expect(await row(t, id)).toEqual(before);
  });

  it('clears optional fields with null', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const res = await patch(t, id, { serial_number: null, store_name: null });
    expect(res.statusCode).toBe(200);
    expect(res.json().product).toMatchObject({ serial_number: null, store_name: null });
    expect(await row(t, id)).toMatchObject({ serial_number: null, store_name: null, brand: 'Bosch' });
  });

  it('treats an empty or whitespace-only optional string as null', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const res = await patch(t, id, { serial_number: '', store_name: '   ' });
    expect(res.statusCode).toBe(200);
    expect(await row(t, id)).toMatchObject({ serial_number: null, store_name: null });
  });

  it('trims text fields before saving', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const res = await patch(t, id, {
      brand: '  Siemens  ',
      model: '\tiQ500 ',
      serial_number: ' SN-1 ',
      store_name: '  Store  ',
    });
    expect(res.statusCode).toBe(200);
    expect(await row(t, id)).toMatchObject({
      brand: 'Siemens',
      model: 'iQ500',
      serial_number: 'SN-1',
      store_name: 'Store',
    });
  });

  it('can set optional fields that were empty at creation', async () => {
    const t = await setup();
    const id = await createProduct(t, { brand: 'Sony', model: 'A7', purchase_date: '2026-01-31' });
    const res = await patch(t, id, { serial_number: 'S1', store_name: 'Shop' });
    expect(res.statusCode).toBe(200);
    expect(await row(t, id)).toMatchObject({ serial_number: 'S1', store_name: 'Shop', purchase_date: '2026-01-31' });
  });

  it('accepts 255-character brand, model, serial_number and store_name', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const s = 'x'.repeat(255);
    const res = await patch(t, id, { brand: s, model: s, serial_number: s, store_name: s });
    expect(res.statusCode).toBe(200);
    expect(await row(t, id)).toMatchObject({ brand: s, model: s, serial_number: s, store_name: s });
  });

  it('does not change the receipt', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const stored = (await row(t, id)).receipt_image_url;
    const objectsBefore = [...t.fakes.storage.objects.keys()];
    expect((await patch(t, id, { brand: 'Other' })).statusCode).toBe(200);
    expect((await row(t, id)).receipt_image_url).toBe(stored);
    expect([...t.fakes.storage.objects.keys()]).toEqual(objectsBefore);
  });
});

describe('PATCH /products/:id purchase_date boundaries (today 2026-06-15)', () => {
  it.each(['2026-06-15', '2026-06-16', '2024-02-29', '2026-01-31', '2006-06-15'])(
    'accepts %s',
    async (date) => {
      const t = await setup();
      const id = await createProduct(t);
      const res = await patch(t, id, { purchase_date: date });
      expect(res.statusCode).toBe(200);
      expect(res.json().product).toMatchObject({ purchase_date: date });
      expect((await row(t, id)).purchase_date).toBe(date);
    },
  );

  it.each([
    ['today + 2 days', '2026-06-17'],
    ['older than 20 years', '2006-06-14'],
    ['nonexistent leap day', '2025-02-29'],
    ['nonexistent day', '2026-02-30'],
    ['month 13', '2026-13-01'],
    ['non-padded format', '2026-6-1'],
    ['other format', '01.06.2026'],
    ['date-time', '2026-06-01T00:00:00Z'],
    ['empty string', ''],
  ])('rejects %s', async (_label, date) => {
    const t = await setup();
    const id = await createProduct(t);
    await expectValidation(t, id, { purchase_date: date }, 'purchase_date');
  });

  it('respects a moved clock (today+1 relative to FakeClock)', async () => {
    const t = await setup();
    const id = await createProduct(t);
    t.fakes.clock.set('2026-12-31T23:30:00Z');
    const ok = await patch(t, id, { purchase_date: '2027-01-01' });
    expect(ok.statusCode).toBe(200);
    await expectValidation(t, id, { purchase_date: '2027-01-02' }, 'purchase_date');
  });
});

describe('PATCH /products/:id validation', () => {
  it.each([
    ['brand null', { brand: null }, 'brand'],
    ['model null', { model: null }, 'model'],
    ['purchase_date null', { purchase_date: null }, 'purchase_date'],
    ['brand empty', { brand: '' }, 'brand'],
    ['brand whitespace', { brand: '   ' }, 'brand'],
    ['model empty', { model: '' }, 'model'],
    ['brand too long', { brand: 'x'.repeat(256) }, 'brand'],
    ['model too long', { model: 'x'.repeat(256) }, 'model'],
    ['serial_number too long', { serial_number: 'x'.repeat(256) }, 'serial_number'],
    ['store_name too long', { store_name: 'x'.repeat(256) }, 'store_name'],
    ['brand not a string', { brand: 123 }, 'brand'],
    ['serial_number not a string', { serial_number: 42 }, 'serial_number'],
    ['purchase_date not a string', { purchase_date: 20260601 }, 'purchase_date'],
  ])('%s → VALIDATION_ERROR', async (_label, body, field) => {
    const t = await setup();
    const id = await createProduct(t);
    await expectValidation(t, id, body, field);
  });

  it.each(['receipt', 'receipt_image_url', 'receipt_url', 'draft_id', 'product_id', 'user_id', 'created_at', 'foo'])(
    'non-editable field %s → VALIDATION_ERROR on that field',
    async (field) => {
      const t = await setup();
      const id = await createProduct(t);
      const value = field === 'draft_id' || field === 'product_id' || field === 'user_id' ? 1 : 'local://x.jpg';
      await expectValidation(t, id, { [field]: value }, field);
    },
  );

  it('rejects a non-editable field even when sent together with valid changes', async () => {
    const t = await setup();
    const id = await createProduct(t);
    await expectValidation(t, id, { brand: 'Siemens', receipt_image_url: 'fake://receipts/other.jpg' }, 'receipt_image_url');
  });

  it('applies nothing when one of several fields is invalid', async () => {
    const t = await setup();
    const id = await createProduct(t);
    await expectValidation(t, id, { brand: 'Siemens', store_name: 'Shop', purchase_date: '2026-06-17' }, 'purchase_date');
  });

  it('reports every invalid field', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const res = await patch(t, id, { brand: '', model: null, purchase_date: '2026-02-30' });
    expect(res.statusCode).toBe(400);
    expect(fieldNames(res.json())).toEqual(expect.arrayContaining(['brand', 'model', 'purchase_date']));
  });

  it('rejects malformed JSON with VALIDATION_ERROR on body', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const before = await row(t, id);
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/products/${id}`,
      payload: '{"brand": "Siemens"',
      headers: { ...t.headers(), 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fieldNames(res.json())).toContain('body');
    expect(await row(t, id)).toEqual(before);
  });

  it('logs validation errors with flow FLOW_7 and the user id', async () => {
    const t = await setup();
    const id = await createProduct(t, baseFields(), ALICE);
    const res = await patch(t, id, { brand: null }, ALICE);
    expect(res.statusCode).toBe(400);
    const aliceId = await userId(t, ALICE);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ user_id: aliceId, flow: 'FLOW_7', error_code: 'VALIDATION_ERROR' }),
      ]),
    );
  });
});

describe('PATCH /products/:id ownership and auth', () => {
  it("returns 404 PRODUCT_NOT_FOUND for another user's product, leaves it unchanged and logs FLOW_7", async () => {
    const t = await setup();
    const id = await createProduct(t, baseFields(), ALICE);
    const before = await row(t, id);

    const res = await patch(t, id, { brand: 'Hacked' }, BOB);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(await row(t, id)).toEqual(before);

    const bobId = await userId(t, BOB);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ user_id: bobId, flow: 'FLOW_7', error_code: 'PRODUCT_NOT_FOUND' }),
      ]),
    );
  });

  it('returns 404 PRODUCT_NOT_FOUND for an empty body on another user\'s product', async () => {
    const t = await setup();
    const id = await createProduct(t, baseFields(), ALICE);
    const res = await patch(t, id, {}, BOB);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
  });

  it('returns 404 PRODUCT_NOT_FOUND for a nonexistent product', async () => {
    const t = await setup();
    const res = await patch(t, 999999, { brand: 'X' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_7', error_code: 'PRODUCT_NOT_FOUND' })]),
    );
  });

  it('returns 404 PRODUCT_NOT_FOUND for a product deleted from the database', async () => {
    const t = await setup();
    const id = await createProduct(t);
    await t.db.query('DELETE FROM products WHERE product_id = $1', [id]);
    const res = await patch(t, id, { brand: 'X' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
  });

  it('requires authentication', async () => {
    const t = await setup();
    const id = await createProduct(t);
    const before = await row(t, id);
    const res = await t.app.inject({
      method: 'PATCH',
      url: `/products/${id}`,
      payload: { brand: 'X' },
      headers: { 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await row(t, id)).toEqual(before);
  });
});

describe('PATCH /products/:id database failures', () => {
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

  it('returns 500 TRANSACTION_FAILED when the update fails, keeps data and logs FLOW_7', async () => {
    const { state, wrapDb } = switchable(/UPDATE\s+"?products"?/i);
    const t = await setup({ wrapDb });
    const id = await createProduct(t, baseFields(), ALICE);
    const before = await row(t, id);

    state.broken = true;
    const res = await patch(t, id, { brand: 'Siemens', purchase_date: '2026-05-01' }, ALICE);
    state.broken = false;

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'TRANSACTION_FAILED' });
    expect(await row(t, id)).toEqual(before);
    expect(await errorLogs(t)).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_7', error_code: 'TRANSACTION_FAILED' })]),
    );
  });

  it('returns 500 TRANSACTION_FAILED when locking the product row fails', async () => {
    const { state, wrapDb } = switchable(/FOR\s+UPDATE/i);
    const t = await setup({ wrapDb });
    const id = await createProduct(t);
    const before = await row(t, id);

    state.broken = true;
    const res = await patch(t, id, { brand: 'Siemens' });
    state.broken = false;

    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ code: 'TRANSACTION_FAILED' });
    expect(await row(t, id)).toEqual(before);
  });

  it('works again after a transient failure (retry by the client)', async () => {
    const { state, wrapDb } = switchable(/UPDATE\s+"?products"?/i);
    const t = await setup({ wrapDb });
    const id = await createProduct(t);

    state.broken = true;
    expect((await patch(t, id, { brand: 'Siemens' })).statusCode).toBe(500);
    state.broken = false;

    const res = await patch(t, id, { brand: 'Siemens' });
    expect(res.statusCode).toBe(200);
    expect((await row(t, id)).brand).toBe('Siemens');
  });
});
