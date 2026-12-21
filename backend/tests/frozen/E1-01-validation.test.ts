import { describe, it, expect, afterEach } from 'vitest';
import { createTestApp, jpegBuffer, multipart } from '../../src/testing/index.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;
type FileField = { filename: string; contentType: string; data: Buffer };

let current: TestApp | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

async function setup(): Promise<TestApp> {
  current = await createTestApp();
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
) {
  const mp = multipart(fields, files);
  return t.app.inject({
    method: 'POST',
    url: '/products',
    payload: mp.payload,
    headers: { ...t.headers(), ...mp.headers },
  });
}

const productCount = async (t: TestApp) =>
  Number((await t.db.query('SELECT count(*)::int AS n FROM products')).rows[0].n);

const fieldNames = (body: { fields?: { field: string }[] }) => (body.fields ?? []).map((f) => f.field);

async function expectValidationError(
  t: TestApp,
  res: Awaited<ReturnType<typeof postProduct>>,
  field: string,
) {
  expect(res.statusCode).toBe(400);
  const body = res.json();
  expect(body).toMatchObject({ code: 'VALIDATION_ERROR' });
  expect(fieldNames(body)).toContain(field);
  expect(await productCount(t)).toBe(0);
  expect(t.fakes.storage.objects.size).toBe(0);
}

const without = (key: string) => {
  const f = validFields();
  delete f[key];
  return f;
};

describe('POST /products validation: required text fields', () => {
  for (const field of ['brand', 'model', 'purchase_date']) {
    it(`rejects a missing ${field}`, async () => {
      const t = await setup();
      await expectValidationError(t, await postProduct(t, without(field)), field);
    });

    it(`treats an empty ${field} as missing`, async () => {
      const t = await setup();
      await expectValidationError(t, await postProduct(t, { ...validFields(), [field]: '' }), field);
    });
  }

  for (const field of ['brand', 'model']) {
    it(`rejects a whitespace-only ${field}`, async () => {
      const t = await setup();
      await expectValidationError(t, await postProduct(t, { ...validFields(), [field]: '    ' }), field);
    });

    it(`accepts ${field} of 255 characters after trimming and rejects 256`, async () => {
      const t = await setup();
      const ok = await postProduct(t, { ...validFields(), [field]: `  ${'a'.repeat(255)}  ` });
      expect(ok.statusCode).toBe(201);
      const row = (await t.db.query(`SELECT ${field} AS v FROM products`)).rows[0];
      expect(row.v).toBe('a'.repeat(255));
      await t.db.query('DELETE FROM products');
      t.fakes.storage.objects.clear();
      await expectValidationError(t, await postProduct(t, { ...validFields(), [field]: 'a'.repeat(256) }), field);
    });
  }

  it('reports every invalid field at once', async () => {
    const t = await setup();
    const res = await postProduct(t, { brand: '', model: ' ', purchase_date: 'nope' });
    await expectValidationError(t, res, 'brand');
    expect(fieldNames(res.json())).toEqual(expect.arrayContaining(['brand', 'model', 'purchase_date']));
  });

  it('logs the validation error to error_logs under FLOW_1', async () => {
    const t = await setup();
    await postProduct(t, without('brand'));
    const logs = (await t.db.query('SELECT flow, error_code FROM error_logs')).rows;
    expect(logs).toEqual(
      expect.arrayContaining([expect.objectContaining({ flow: 'FLOW_1', error_code: 'VALIDATION_ERROR' })]),
    );
  });
});

describe('POST /products validation: optional text fields', () => {
  for (const field of ['serial_number', 'store_name']) {
    it(`accepts ${field} of 255 characters and rejects 256`, async () => {
      const t = await setup();
      const ok = await postProduct(t, { ...validFields(), [field]: 'x'.repeat(255) });
      expect(ok.statusCode).toBe(201);
      await t.db.query('DELETE FROM products');
      t.fakes.storage.objects.clear();
      await expectValidationError(t, await postProduct(t, { ...validFields(), [field]: 'x'.repeat(256) }), field);
    });
  }
});

describe('POST /products validation: purchase_date', () => {
  // default FakeClock: 2026-06-15T10:00:00Z
  for (const bad of ['2026-6-01', '01.06.2026', '2026/06/01', '2026-06-01T00:00:00Z', '20260601', 'yesterday']) {
    it(`rejects malformed date "${bad}"`, async () => {
      const t = await setup();
      await expectValidationError(t, await postProduct(t, { ...validFields(), purchase_date: bad }), 'purchase_date');
    });
  }

  for (const bad of ['2026-02-29', '2025-04-31', '2026-13-01', '2026-00-10', '2026-01-00', '2026-01-32']) {
    it(`rejects non-existent calendar date ${bad}`, async () => {
      const t = await setup();
      await expectValidationError(t, await postProduct(t, { ...validFields(), purchase_date: bad }), 'purchase_date');
    });
  }

  it('accepts a leap day', async () => {
    const t = await setup();
    const res = await postProduct(t, { ...validFields(), purchase_date: '2024-02-29' });
    expect(res.statusCode).toBe(201);
    expect((await t.db.query('SELECT purchase_date FROM products')).rows[0].purchase_date).toBe('2024-02-29');
  });

  for (const ok of ['2026-06-15', '2026-06-16', '2006-06-15']) {
    it(`accepts boundary date ${ok}`, async () => {
      const t = await setup();
      const res = await postProduct(t, { ...validFields(), purchase_date: ok });
      expect(res.statusCode).toBe(201);
      expect((await t.db.query('SELECT purchase_date FROM products')).rows[0].purchase_date).toBe(ok);
    });
  }

  for (const bad of ['2026-06-17', '2006-06-14']) {
    it(`rejects out-of-range date ${bad}`, async () => {
      const t = await setup();
      await expectValidationError(t, await postProduct(t, { ...validFields(), purchase_date: bad }), 'purchase_date');
    });
  }

  it('computes the range from the injected clock (UTC), including over month and leap boundaries', async () => {
    const t = await setup();
    t.fakes.clock.set('2028-02-29T23:30:00Z');
    expect((await postProduct(t, { ...validFields(), purchase_date: '2028-03-01' })).statusCode).toBe(201);
    expect((await postProduct(t, { ...validFields(), purchase_date: '2008-02-29' })).statusCode).toBe(201);
    await t.db.query('DELETE FROM products');
    t.fakes.storage.objects.clear();
    await expectValidationError(t, await postProduct(t, { ...validFields(), purchase_date: '2028-03-02' }), 'purchase_date');
    await expectValidationError(t, await postProduct(t, { ...validFields(), purchase_date: '2008-02-28' }), 'purchase_date');
  });

  it('allows today + 1 across a year boundary', async () => {
    const t = await setup();
    t.fakes.clock.set('2026-12-31T00:05:00Z');
    expect((await postProduct(t, { ...validFields(), purchase_date: '2027-01-01' })).statusCode).toBe(201);
    await t.db.query('DELETE FROM products');
    t.fakes.storage.objects.clear();
    await expectValidationError(t, await postProduct(t, { ...validFields(), purchase_date: '2027-01-02' }), 'purchase_date');
  });
});

describe('POST /products validation: receipt', () => {
  it('requires a receipt when no draft_id is given', async () => {
    const t = await setup();
    await expectValidationError(t, await postProduct(t, validFields(), {}), 'receipt');
  });

  it('rejects a file that is not JPEG, PNG or HEIC even if declared as image/jpeg', async () => {
    const t = await setup();
    const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
    await expectValidationError(
      t,
      await postProduct(t, validFields(), { receipt: { filename: 'r.jpg', contentType: 'image/jpeg', data: gif } }),
      'receipt',
    );
  });

  it('rejects an empty file', async () => {
    const t = await setup();
    await expectValidationError(
      t,
      await postProduct(t, validFields(), { receipt: { filename: 'r.jpg', contentType: 'image/jpeg', data: Buffer.alloc(0) } }),
      'receipt',
    );
  });

  it('rejects a receipt larger than 10 MB with VALIDATION_ERROR on receipt', async () => {
    const t = await setup();
    await expectValidationError(t, await postProduct(t, validFields(), { receipt: jpegReceipt(jpegBuffer(10_485_761)) }), 'receipt');
  });

  it('rejects a receipt sent together with draft_id', async () => {
    const t = await setup();
    await expectValidationError(t, await postProduct(t, { ...validFields(), draft_id: '1' }), 'receipt');
  });

  it('validates fields before uploading the receipt', async () => {
    const t = await setup();
    t.fakes.storage.failNext('put');
    const res = await postProduct(t, without('model'));
    await expectValidationError(t, res, 'model');
  });
});
