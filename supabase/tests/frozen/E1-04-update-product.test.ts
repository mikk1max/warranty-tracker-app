import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Field = { field: string; message?: string };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E1-04 update_product', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const register = async (uid: string, over: Record<string, unknown> = {}, now: string = NOW) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: {
        brand: 'Sony',
        model: 'WH-1000XM5',
        serial_number: 'SN-1',
        store_name: 'MediaMarkt',
        purchase_date: '2026-01-15',
        receipt_path: `${uid}/receipt.jpg`,
        ...over,
      },
      p_now: now,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const update = (uid: string, id: number, p: unknown, now: string = NOW) =>
    db.asUser(uid).rpc('update_product', { p_product_id: id, p, p_now: now });

  const productRow = async (id: number) =>
    rows<Record<string, any>>(
      await db.query(
        `SELECT product_id::int AS product_id, user_id::text AS user_id, brand, model, serial_number, store_name,
                to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date, receipt_path
         FROM public.products WHERE product_id = $1`,
        [id],
      ),
    )[0];

  const logCount = async (uid: string | null, code: string, flow = 'FLOW_7') =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id IS NOT DISTINCT FROM $1::uuid AND flow = $2 AND error_code = $3`,
        [uid, flow, code],
      ),
    )[0].n;

  const allLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  const fieldNames = (res: any): string[] => ((res?.fields ?? []) as Field[]).map((f) => f.field);

  const expectInvalid = async (id: number, p: unknown, field: string, now: string = NOW) => {
    const before = await productRow(id);
    const logsBefore = await logCount(userA, 'VALIDATION_ERROR');
    const res = await update(userA, id, p, now);
    expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(Array.isArray(res.fields)).toBe(true);
    expect(fieldNames(res)).toContain(field);
    expect(await productRow(id)).toEqual(before);
    expect(await logCount(userA, 'VALIDATION_ERROR')).toBe(logsBefore + 1);
    return res;
  };

  const expectValid = async (id: number, p: unknown, now: string = NOW) => {
    const res = await update(userA, id, p, now);
    expect(res).toMatchObject({ ok: true });
    return res;
  };

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  describe('happy path', () => {
    it('updates all editable product fields and returns {ok, product, warranties}', async () => {
      const id = await register(userA);
      const res = await update(userA, id, {
        brand: 'Bosch',
        model: 'Serie 6',
        serial_number: 'X-9',
        store_name: 'Euro RTV',
        purchase_date: '2025-12-31',
      });
      expect(res).toMatchObject({
        ok: true,
        product: {
          product_id: id,
          brand: 'Bosch',
          model: 'Serie 6',
          serial_number: 'X-9',
          store_name: 'Euro RTV',
          purchase_date: '2025-12-31',
          receipt_path: `${userA}/receipt.jpg`,
        },
      });
      expect(typeof res.product.created_at).toBe('string');
      expect(Array.isArray(res.warranties)).toBe(true);
      expect(await productRow(id)).toMatchObject({
        user_id: userA,
        brand: 'Bosch',
        model: 'Serie 6',
        serial_number: 'X-9',
        store_name: 'Euro RTV',
        purchase_date: '2025-12-31',
        receipt_path: `${userA}/receipt.jpg`,
      });
    });

    it('response product matches get_product afterwards', async () => {
      const id = await register(userA);
      const res = await expectValid(id, { model: 'WH-1000XM6' });
      const got = await db.asUser(userA).rpc('get_product', { p_product_id: id, p_now: NOW });
      expect(got).toMatchObject({ ok: true });
      for (const key of ['product_id', 'brand', 'model', 'serial_number', 'store_name', 'purchase_date', 'receipt_path', 'created_at']) {
        expect(res.product[key]).toEqual(got.product[key]);
      }
    });

    it('missing fields stay unchanged (PATCH semantics)', async () => {
      const id = await register(userA);
      const res = await expectValid(id, { store_name: 'Komputronik' });
      const expected = {
        brand: 'Sony',
        model: 'WH-1000XM5',
        serial_number: 'SN-1',
        store_name: 'Komputronik',
        purchase_date: '2026-01-15',
        receipt_path: `${userA}/receipt.jpg`,
      };
      expect(res.product).toMatchObject(expected);
      expect(await productRow(id)).toMatchObject(expected);
    });

    it('empty patch {} returns ok and changes nothing', async () => {
      const id = await register(userA);
      const before = await productRow(id);
      const res = await expectValid(id, {});
      expect(res.product).toMatchObject({
        product_id: id,
        brand: 'Sony',
        model: 'WH-1000XM5',
        serial_number: 'SN-1',
        store_name: 'MediaMarkt',
        purchase_date: '2026-01-15',
        receipt_path: `${userA}/receipt.jpg`,
      });
      expect(Array.isArray(res.warranties)).toBe(true);
      expect(await productRow(id)).toEqual(before);
    });

    it('null clears optional fields', async () => {
      const id = await register(userA);
      const res = await expectValid(id, { serial_number: null, store_name: null });
      expect(res.product).toMatchObject({ serial_number: null, store_name: null, brand: 'Sony' });
      expect(await productRow(id)).toMatchObject({ serial_number: null, store_name: null });
    });

    it('empty or whitespace-only optional fields are stored as null', async () => {
      const id = await register(userA);
      await expectValid(id, { serial_number: '', store_name: '   ' });
      expect(await productRow(id)).toMatchObject({ serial_number: null, store_name: null });
    });

    it('trims brand, model, serial_number and store_name', async () => {
      const id = await register(userA);
      const res = await expectValid(id, {
        brand: '  LG  ',
        model: '\tOLED55 ',
        serial_number: ' S-2  ',
        store_name: '  Media Expert ',
      });
      const expected = { brand: 'LG', model: 'OLED55', serial_number: 'S-2', store_name: 'Media Expert' };
      expect(res.product).toMatchObject(expected);
      expect(await productRow(id)).toMatchObject(expected);
    });

    it('accepts 255-character fields after trimming', async () => {
      const id = await register(userA);
      const s = 'z'.repeat(255);
      await expectValid(id, { brand: ` ${s} `, model: s, serial_number: s, store_name: s });
      expect(await productRow(id)).toMatchObject({ brand: s, model: s, serial_number: s, store_name: s });
    });

    it('accepts valid commercial warranty fields', async () => {
      const id = await register(userA);
      await expectValid(id, { commercial_period_months: 12, commercial_terms: 'Door-to-door service' });
      await expectValid(id, { commercial_period_months: 1 });
      await expectValid(id, { commercial_period_months: 120 });
    });

    it('can be repeated with the same patch (idempotent result)', async () => {
      const id = await register(userA);
      const r1 = await expectValid(id, { brand: 'Apple', purchase_date: '2026-02-01' });
      const r2 = await expectValid(id, { brand: 'Apple', purchase_date: '2026-02-01' });
      expect(r2.product).toMatchObject({ brand: 'Apple', purchase_date: '2026-02-01' });
      expect(r1.product.created_at).toEqual(r2.product.created_at);
    });

    it('does not write error logs on success', async () => {
      const id = await register(userA);
      const before = await allLogs();
      await expectValid(id, { brand: 'Philips' });
      expect(await allLogs()).toBe(before);
    });
  });

  describe('validation: brand and model', () => {
    for (const field of ['brand', 'model'] as const) {
      it(`${field} null`, async () => {
        await expectInvalid(await register(userA), { [field]: null }, field);
      });
      it(`${field} empty`, async () => {
        await expectInvalid(await register(userA), { [field]: '' }, field);
      });
      it(`${field} whitespace only`, async () => {
        await expectInvalid(await register(userA), { [field]: '   ' }, field);
      });
      it(`${field} longer than 255 characters`, async () => {
        await expectInvalid(await register(userA), { [field]: 'b'.repeat(256) }, field);
      });
    }

    it('reports every invalid field and not the valid ones', async () => {
      const id = await register(userA);
      const res = await expectInvalid(id, { brand: '', model: null, store_name: 'OK' }, 'brand');
      expect(fieldNames(res)).toEqual(expect.arrayContaining(['brand', 'model']));
      expect(fieldNames(res)).not.toContain('store_name');
      expect(fieldNames(res)).not.toContain('purchase_date');
    });

    it('an invalid field rejects the whole patch (valid fields are not applied)', async () => {
      const id = await register(userA);
      await expectInvalid(id, { brand: 'Valid', model: '' }, 'model');
      expect(await productRow(id)).toMatchObject({ brand: 'Sony', model: 'WH-1000XM5' });
    });
  });

  describe('validation: serial_number and store_name', () => {
    for (const field of ['serial_number', 'store_name'] as const) {
      it(`${field} longer than 255 characters`, async () => {
        await expectInvalid(await register(userA), { [field]: 'c'.repeat(256) }, field);
      });
    }
  });

  describe('validation: non-editable and unknown fields', () => {
    const fields: [string, unknown][] = [
      ['receipt', 'x.jpg'],
      ['receipt_path', 'some/other.jpg'],
      ['receipt_image_url', 'https://example.com/x.jpg'],
      ['draft_id', 1],
      ['user_id', '00000000-0000-0000-0000-000000000000'],
      ['product_id', 123],
      ['created_at', '2026-01-01T00:00:00Z'],
      ['color', 'red'],
    ];
    for (const [field, value] of fields) {
      it(`rejects ${field}`, async () => {
        await expectInvalid(await register(userA), { [field]: value }, field);
      });
    }

    it('rejects receipt_path even when it is the current path', async () => {
      const id = await register(userA);
      await expectInvalid(id, { receipt_path: `${userA}/receipt.jpg` }, 'receipt_path');
    });

    it('rejects receipt_path set to null and keeps the stored path', async () => {
      const id = await register(userA);
      await expectInvalid(id, { receipt_path: null }, 'receipt_path');
      expect(await productRow(id)).toMatchObject({ receipt_path: `${userA}/receipt.jpg` });
    });

    it('rejects a non-editable field combined with valid changes', async () => {
      const id = await register(userA);
      await expectInvalid(id, { brand: 'Valid', draft_id: 5 }, 'draft_id');
      expect(await productRow(id)).toMatchObject({ brand: 'Sony' });
    });
  });

  describe('validation: commercial warranty fields', () => {
    for (const value of [0, -1, 121, 1.5]) {
      it(`rejects commercial_period_months ${value}`, async () => {
        await expectInvalid(await register(userA), { commercial_period_months: value }, 'commercial_period_months');
      });
    }

    it('rejects commercial_terms longer than 2000 characters', async () => {
      const id = await register(userA);
      await expectInvalid(
        id,
        { commercial_period_months: 12, commercial_terms: 't'.repeat(2001) },
        'commercial_terms',
      );
    });

    it('rejects commercial_terms when the merged result has no period', async () => {
      const id = await register(userA);
      await expectInvalid(id, { commercial_terms: 'Extended terms' }, 'commercial_terms');
    });
  });

  describe('validation: purchase_date', () => {
    const bad: unknown[] = [
      null,
      '',
      'abc',
      '2026-1-15',
      '20260115',
      '2026/01/15',
      '2026-01-15T00:00:00Z',
      '2026-13-01',
      '2026-02-30',
      '2026-04-31',
      '2025-02-29',
      20260115,
    ];
    for (const value of bad) {
      it(`rejects ${JSON.stringify(value)}`, async () => {
        await expectInvalid(await register(userA), { purchase_date: value }, 'purchase_date');
      });
    }

    it('accepts a leap day', async () => {
      const id = await register(userA);
      await expectValid(id, { purchase_date: '2024-02-29' });
      expect(await productRow(id)).toMatchObject({ purchase_date: '2024-02-29' });
    });

    it('accepts today and today + 1 day, rejects today + 2 days', async () => {
      const id = await register(userA);
      await expectValid(id, { purchase_date: '2026-06-15' });
      await expectValid(id, { purchase_date: '2026-06-16' });
      expect(await productRow(id)).toMatchObject({ purchase_date: '2026-06-16' });
      await expectInvalid(id, { purchase_date: '2026-06-17' }, 'purchase_date');
    });

    it('accepts exactly 240 months back, rejects one day older', async () => {
      const id = await register(userA);
      await expectValid(id, { purchase_date: '2006-06-15' });
      await expectInvalid(id, { purchase_date: '2006-06-14' }, 'purchase_date');
    });

    it('uses the UTC day of p_now', async () => {
      const id = await register(userA);
      await expectValid(id, { purchase_date: '2026-06-16' }, '2026-06-16T01:30:00+03:00');
      await expectInvalid(id, { purchase_date: '2026-06-17' }, 'purchase_date', '2026-06-16T01:30:00+03:00');
      await expectInvalid(id, { purchase_date: '2026-06-17' }, 'purchase_date', '2026-06-15T23:59:59Z');
    });

    it('leap-day today: lower bound is 2008-02-29, upper bound 2028-03-01', async () => {
      const now = '2028-02-29T12:00:00Z';
      const id = await register(userA, {}, now);
      await expectValid(id, { purchase_date: '2008-02-29' }, now);
      await expectInvalid(id, { purchase_date: '2008-02-28' }, 'purchase_date', now);
      await expectValid(id, { purchase_date: '2028-03-01' }, now);
      await expectInvalid(id, { purchase_date: '2028-03-02' }, 'purchase_date', now);
    });

    it('month-end today: today + 1 crosses the month and the lower bound is clamped', async () => {
      const now = '2026-01-31T12:00:00Z';
      const id = await register(userA, { purchase_date: '2026-01-10' }, now);
      await expectValid(id, { purchase_date: '2026-02-01' }, now);
      await expectInvalid(id, { purchase_date: '2026-02-02' }, 'purchase_date', now);
      await expectValid(id, { purchase_date: '2006-01-31' }, now);
      await expectInvalid(id, { purchase_date: '2006-01-30' }, 'purchase_date', now);
    });

    it('year-end today: today + 1 day is in the next year', async () => {
      const now = '2026-12-31T23:30:00Z';
      const id = await register(userA, {}, now);
      await expectValid(id, { purchase_date: '2027-01-01' }, now);
      await expectInvalid(id, { purchase_date: '2027-01-02' }, 'purchase_date', now);
    });
  });

  describe('ownership and existence', () => {
    it("another user's product gives PRODUCT_NOT_FOUND, is unchanged and the error is logged as FLOW_7", async () => {
      const id = await register(userA);
      const before = await productRow(id);
      const logsBefore = await logCount(userB, 'PRODUCT_NOT_FOUND');
      const res = await update(userB, id, { brand: 'Hacked' });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(res.product ?? null).toBeNull();
      expect(await productRow(id)).toEqual(before);
      expect(await logCount(userB, 'PRODUCT_NOT_FOUND')).toBe(logsBefore + 1);
    });

    it("another user's product with an empty patch also gives PRODUCT_NOT_FOUND", async () => {
      const id = await register(userA);
      const res = await update(userB, id, {});
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });

    it('a non-existent product gives PRODUCT_NOT_FOUND', async () => {
      const logsBefore = await logCount(userA, 'PRODUCT_NOT_FOUND');
      const res = await update(userA, 987654321, { brand: 'Nope' });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(await logCount(userA, 'PRODUCT_NOT_FOUND')).toBe(logsBefore + 1);
    });

    it('user B cannot change the product through a direct UPDATE either', async () => {
      const id = await register(userA);
      try {
        await db.asUser(userB).query(`UPDATE public.products SET brand = 'Hacked' WHERE product_id = $1`, [id]);
      } catch {
        // a permission error is also acceptable
      }
      expect(await productRow(id)).toMatchObject({ brand: 'Sony' });
    });
  });

  describe('session and unexpected errors', () => {
    it('without a session returns UNAUTHENTICATED, changes nothing and logs nothing', async () => {
      const id = await register(userA);
      const before = await productRow(id);
      const logs = await allLogs();
      const res = await db.asAnon().rpc('update_product', { p_product_id: id, p: { brand: 'X' }, p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(await productRow(id)).toEqual(before);
      expect(await allLogs()).toBe(logs);
    });

    it('unexpected database error returns TRANSACTION_FAILED, logs FLOW_7 and rolls back', async () => {
      const id = await register(userA);
      const before = await productRow(id);
      await db.query(`
        CREATE OR REPLACE FUNCTION public.e1_04_fail_update() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'simulated failure'; END $$
      `);
      await db.query(`
        CREATE TRIGGER e1_04_fail_update BEFORE UPDATE ON public.products
          FOR EACH ROW EXECUTE FUNCTION public.e1_04_fail_update()
      `);
      try {
        const logsBefore = await logCount(userA, 'TRANSACTION_FAILED');
        const res = await update(userA, id, { brand: 'Changed', store_name: null });
        expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
        expect(await productRow(id)).toEqual(before);
        expect(await logCount(userA, 'TRANSACTION_FAILED')).toBe(logsBefore + 1);
      } finally {
        await db.query(`DROP TRIGGER IF EXISTS e1_04_fail_update ON public.products`);
      }

      const ok = await expectValid(id, { brand: 'Changed' });
      expect(ok.product).toMatchObject({ brand: 'Changed' });
    });
  });
});
