import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Field = { field: string; message?: string };
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E1-02 register_product', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const base = (uid: string, over: Record<string, unknown> = {}) => ({
    brand: 'Sony',
    model: 'WH-1000XM5',
    purchase_date: '2026-01-15',
    receipt_path: `${uid}/receipt-1.jpg`,
    ...over,
  });

  const reg = (uid: string, p: Record<string, unknown>, now: string = NOW) =>
    db.asUser(uid).rpc('register_product', { p, p_now: now });

  const productRow = async (id: number) =>
    rows<Record<string, any>>(
      await db.query(
        `SELECT product_id::int AS product_id, user_id::text AS user_id, brand, model, serial_number, store_name,
                to_char(purchase_date, 'YYYY-MM-DD') AS purchase_date, receipt_path
         FROM public.products WHERE product_id = $1`,
        [id],
      ),
    )[0];

  const productCount = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.products`))[0].n;

  const logCount = async (uid: string, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs WHERE user_id = $1 AND flow = 'FLOW_1' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  const fieldNames = (res: any): string[] => ((res?.fields ?? []) as Field[]).map((f) => f.field);

  const expectInvalid = async (uid: string, p: Record<string, unknown>, field: string, now: string = NOW) => {
    const productsBefore = await productCount();
    const logsBefore = await logCount(uid, 'VALIDATION_ERROR');
    const res = await reg(uid, p, now);
    expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(Array.isArray(res.fields)).toBe(true);
    expect(fieldNames(res)).toContain(field);
    expect(await productCount()).toBe(productsBefore);
    expect(await logCount(uid, 'VALIDATION_ERROR')).toBe(logsBefore + 1);
    return res;
  };

  const expectValid = async (uid: string, p: Record<string, unknown>, now: string = NOW) => {
    const res = await reg(uid, p, now);
    expect(res).toMatchObject({ ok: true });
    expect(typeof res.product_id).toBe('number');
    return res.product_id as number;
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
    it('returns {ok:true, product_id} and stores the product for the caller', async () => {
      const res = await reg(
        userA,
        base(userA, { serial_number: 'SN-001', store_name: 'MediaMarkt', receipt_path: `${userA}/happy.jpg` }),
      );
      expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
      const row = await productRow(res.product_id);
      expect(row).toMatchObject({
        user_id: userA,
        brand: 'Sony',
        model: 'WH-1000XM5',
        serial_number: 'SN-001',
        store_name: 'MediaMarkt',
        purchase_date: '2026-01-15',
        receipt_path: `${userA}/happy.jpg`,
      });
    });

    it('trims brand, model, serial_number and store_name', async () => {
      const id = await expectValid(
        userA,
        base(userA, { brand: '  Bosch  ', model: '\tSerie 6 ', serial_number: '  X-1 ', store_name: ' Euro RTV  ' }),
      );
      expect(await productRow(id)).toMatchObject({
        brand: 'Bosch',
        model: 'Serie 6',
        serial_number: 'X-1',
        store_name: 'Euro RTV',
      });
    });

    it('stores empty or whitespace-only optional fields as null', async () => {
      const id = await expectValid(userA, base(userA, { serial_number: '', store_name: '   ' }));
      expect(await productRow(id)).toMatchObject({ serial_number: null, store_name: null });
    });

    it('accepts missing and null optional fields', async () => {
      const id1 = await expectValid(userA, base(userA));
      expect(await productRow(id1)).toMatchObject({ serial_number: null, store_name: null });
      const id2 = await expectValid(userA, base(userA, { serial_number: null, store_name: null }));
      expect(await productRow(id2)).toMatchObject({ serial_number: null, store_name: null });
    });

    it('accepts 255-character fields (after trimming)', async () => {
      const s = 'a'.repeat(255);
      const id = await expectValid(
        userA,
        base(userA, { brand: `  ${s}  `, model: s, serial_number: s, store_name: s }),
      );
      expect(await productRow(id)).toMatchObject({ brand: s, model: s, serial_number: s, store_name: s });
    });

    it('accepts commercial warranty fields', async () => {
      await expectValid(userA, base(userA, { commercial_period_months: 12, commercial_terms: 'Door-to-door service' }));
    });

    it('returns distinct product ids for consecutive registrations', async () => {
      const a = await expectValid(userA, base(userA));
      const b = await expectValid(userA, base(userA));
      expect(a).not.toBe(b);
    });
  });

  describe('validation: brand and model', () => {
    for (const field of ['brand', 'model'] as const) {
      it(`${field} missing`, async () => {
        const p = base(userA);
        delete (p as Record<string, unknown>)[field];
        await expectInvalid(userA, p, field);
      });
      it(`${field} null`, async () => {
        await expectInvalid(userA, base(userA, { [field]: null }), field);
      });
      it(`${field} empty`, async () => {
        await expectInvalid(userA, base(userA, { [field]: '' }), field);
      });
      it(`${field} whitespace only`, async () => {
        await expectInvalid(userA, base(userA, { [field]: '    ' }), field);
      });
      it(`${field} longer than 255 characters`, async () => {
        await expectInvalid(userA, base(userA, { [field]: 'b'.repeat(256) }), field);
      });
    }

    it('reports every invalid field and not the valid ones', async () => {
      const res = await expectInvalid(userA, base(userA, { brand: '', model: '' }), 'brand');
      expect(fieldNames(res)).toEqual(expect.arrayContaining(['brand', 'model']));
      expect(fieldNames(res)).not.toContain('purchase_date');
      expect(fieldNames(res)).not.toContain('receipt');
    });
  });

  describe('validation: serial_number and store_name', () => {
    for (const field of ['serial_number', 'store_name'] as const) {
      it(`${field} longer than 255 characters`, async () => {
        const res = await expectInvalid(userA, base(userA, { [field]: 'c'.repeat(256) }), field);
        expect(fieldNames(res)).not.toContain('brand');
      });
    }
  });

  describe('validation: purchase_date format', () => {
    it('missing', async () => {
      const p = base(userA);
      delete (p as Record<string, unknown>).purchase_date;
      await expectInvalid(userA, p, 'purchase_date');
    });

    const bad: unknown[] = [
      null,
      '',
      'abc',
      '2026-1-15',
      '2026-01-5',
      '20260115',
      '15-01-2026',
      '2026/01/15',
      '2026-01-15T00:00:00Z',
      ' 2026-01-15',
      '2026-13-01',
      '2026-00-10',
      '2026-02-30',
      '2026-04-31',
      '2025-02-29',
      20260115,
    ];
    for (const value of bad) {
      it(`rejects ${JSON.stringify(value)}`, async () => {
        await expectInvalid(userA, base(userA, { purchase_date: value }), 'purchase_date');
      });
    }

    it('accepts a leap day', async () => {
      const id = await expectValid(userA, base(userA, { purchase_date: '2024-02-29' }));
      expect(await productRow(id)).toMatchObject({ purchase_date: '2024-02-29' });
    });
  });

  describe('validation: purchase_date range (today = UTC day of p_now)', () => {
    it('accepts today', async () => {
      await expectValid(userA, base(userA, { purchase_date: '2026-06-15' }));
    });

    it('accepts today + 1 day', async () => {
      const id = await expectValid(userA, base(userA, { purchase_date: '2026-06-16' }));
      expect(await productRow(id)).toMatchObject({ purchase_date: '2026-06-16' });
    });

    it('rejects today + 2 days', async () => {
      await expectInvalid(userA, base(userA, { purchase_date: '2026-06-17' }), 'purchase_date');
    });

    it('accepts exactly 240 months back', async () => {
      await expectValid(userA, base(userA, { purchase_date: '2006-06-15' }));
    });

    it('rejects one day older than 240 months back', async () => {
      await expectInvalid(userA, base(userA, { purchase_date: '2006-06-14' }), 'purchase_date');
    });

    it('uses the UTC day of p_now, not its local offset', async () => {
      // 2026-06-15T23:30-05:00 is 2026-06-16T04:30Z, so today = 2026-06-16
      await expectValid(userA, base(userA, { purchase_date: '2026-06-17' }), '2026-06-15T23:30:00-05:00');
      // 2026-06-16T01:30+03:00 is 2026-06-15T22:30Z, so today = 2026-06-15
      await expectInvalid(userA, base(userA, { purchase_date: '2026-06-17' }), 'purchase_date', '2026-06-16T01:30:00+03:00');
    });

    it('end of UTC day still counts as that day', async () => {
      await expectInvalid(userA, base(userA, { purchase_date: '2026-06-17' }), 'purchase_date', '2026-06-15T23:59:59Z');
      await expectValid(userA, base(userA, { purchase_date: '2026-06-17' }), '2026-06-16T00:00:00Z');
    });

    it('leap-day today: lower bound is 2008-02-29', async () => {
      const now = '2028-02-29T12:00:00Z';
      await expectValid(userA, base(userA, { purchase_date: '2008-02-29' }), now);
      await expectInvalid(userA, base(userA, { purchase_date: '2008-02-28' }), 'purchase_date', now);
      await expectValid(userA, base(userA, { purchase_date: '2028-03-01' }), now);
      await expectInvalid(userA, base(userA, { purchase_date: '2028-03-02' }), 'purchase_date', now);
    });

    it('month-end today: today + 1 day crosses the month', async () => {
      const now = '2026-01-31T08:00:00Z';
      await expectValid(userA, base(userA, { purchase_date: '2026-02-01' }), now);
      await expectInvalid(userA, base(userA, { purchase_date: '2026-02-02' }), 'purchase_date', now);
      await expectValid(userA, base(userA, { purchase_date: '2006-01-31' }), now);
      await expectInvalid(userA, base(userA, { purchase_date: '2006-01-30' }), 'purchase_date', now);
    });
  });

  describe('validation: receipt', () => {
    it('neither receipt_path nor draft_id', async () => {
      const p = base(userA);
      delete (p as Record<string, unknown>).receipt_path;
      const res = await expectInvalid(userA, p, 'receipt');
      expect(fieldNames(res)).not.toContain('brand');
    });

    it('receipt_path null', async () => {
      await expectInvalid(userA, base(userA, { receipt_path: null }), 'receipt');
    });

    it('receipt_path empty', async () => {
      await expectInvalid(userA, base(userA, { receipt_path: '' }), 'receipt');
    });

    it('both receipt_path and draft_id', async () => {
      await expectInvalid(userA, base(userA, { draft_id: 1 }), 'receipt');
    });

    it("receipt_path in another user's folder", async () => {
      await expectInvalid(userA, base(userA, { receipt_path: `${userB}/receipt.jpg` }), 'receipt');
    });

    it('receipt_path without the user folder prefix', async () => {
      await expectInvalid(userA, base(userA, { receipt_path: 'receipt.jpg' }), 'receipt');
      await expectInvalid(userA, base(userA, { receipt_path: `/${userA}/receipt.jpg` }), 'receipt');
      await expectInvalid(userA, base(userA, { receipt_path: `${userA}x/receipt.jpg` }), 'receipt');
      await expectInvalid(userA, base(userA, { receipt_path: `${userA}receipt.jpg` }), 'receipt');
    });
  });

  describe('error log for validation', () => {
    it('writes a FLOW_1 VALIDATION_ERROR row for the caller', async () => {
      const before = rows<{ n: number }>(
        await db.query(`SELECT coalesce(max(error_id), 0)::int AS n FROM public.error_logs`),
      )[0].n;
      await reg(userB, base(userB, { brand: '' }));
      const logs = rows<{ user_id: string; flow: string; error_code: string }>(
        await db.query(
          `SELECT user_id::text AS user_id, flow, error_code FROM public.error_logs WHERE error_id > $1`,
          [before],
        ),
      );
      expect(logs).toEqual([expect.objectContaining({ user_id: userB, flow: 'FLOW_1', error_code: 'VALIDATION_ERROR' })]);
    });
  });

  describe('user isolation', () => {
    it('owner is always the caller, and other users cannot see the product', async () => {
      const id = await expectValid(userA, base(userA, { brand: 'Isolated' }));
      expect(await productRow(id)).toMatchObject({ user_id: userA });

      const seenByB = rows(
        await db.asUser(userB).query(`SELECT product_id FROM public.products WHERE product_id = $1`, [id]),
      );
      expect(seenByB).toHaveLength(0);

      const seenByA = rows(
        await db.asUser(userA).query(`SELECT product_id FROM public.products WHERE product_id = $1`, [id]),
      );
      expect(seenByA).toHaveLength(1);
    });

    it('user_id in the payload does not change the owner', async () => {
      const res = await reg(userB, { ...base(userB), user_id: userA });
      if (res.ok) {
        expect(await productRow(res.product_id)).toMatchObject({ user_id: userB });
      } else {
        expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      }
      const owned = rows<{ n: number }>(
        await db.query(`SELECT count(*)::int AS n FROM public.products WHERE user_id = $1 AND receipt_path LIKE $2`, [
          userA,
          `${userB}/%`,
        ]),
      )[0].n;
      expect(owned).toBe(0);
    });
  });
});
