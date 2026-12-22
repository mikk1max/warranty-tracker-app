import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Warranty = { type: string; period_months: number; expiry_date: string; state: string; terms: string | null };
type Item = {
  product_id: number;
  brand: string;
  model: string;
  serial_number: string | null;
  store_name: string | null;
  purchase_date: string;
  receipt_path: string;
  warranties: Warranty[];
  repairs: { repair_date: string; description: string | null; cost: number | null; service_center: string | null }[];
};

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;
const NOW = '2026-06-15T10:00:00Z';
const byType = (ws: Warranty[] | undefined, type: string) => (ws ?? []).find((w) => w.type === type);

describe('E6-02 exports bucket and get_export_data', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let pA1: number;
  let pA2: number;
  let pA3: number;
  let pB1: number;

  const register = async (uid: string, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('register_product', { p, p_now: NOW });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const addRepair = async (uid: string, productId: number, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('add_repair', { p_product_id: productId, p, p_now: NOW });
    expect(res).toMatchObject({ ok: true });
  };

  const exportData = (uid: string, ids: unknown, now: string = NOW) =>
    db.asUser(uid).rpc('get_export_data', { p_product_ids: ids, p_now: now });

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
    userA = await db.createUser('e6-02-gd-a@example.com');
    userB = await db.createUser('e6-02-gd-b@example.com');

    pA1 = await register(userA, {
      brand: 'Bosch',
      model: 'WAN28',
      serial_number: 'SN1',
      store_name: 'MediaMarkt',
      purchase_date: '2026-01-31',
      commercial_period_months: 36,
      commercial_terms: 'Door-to-door',
      receipt_path: `${userA}/a1.jpg`,
    });
    await addRepair(userA, pA1, { repair_date: '2026-03-10', description: 'Pump', cost: 100.5, service_center: 'Serwis' });
    await addRepair(userA, pA1, { repair_date: '2026-05-20', cost: 50 });

    pA2 = await register(userA, {
      brand: 'Samsung',
      model: 'QE55',
      purchase_date: '2025-08-31',
      receipt_path: `${userA}/a2.jpg`,
    });

    pA3 = await register(userA, {
      brand: 'LG',
      model: 'OLED',
      purchase_date: '2024-06-15',
      commercial_period_months: 6,
      receipt_path: `${userA}/a3.jpg`,
    });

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

  describe('exports bucket', () => {
    it('exists and is private', async () => {
      const r = rows<{ id: string; public: boolean }>(
        await db.query(`SELECT id::text AS id, public FROM storage.buckets WHERE id = 'exports'`),
      );
      expect(r).toHaveLength(1);
      expect(r[0].public).toBe(false);
    });

    it('authenticated users cannot write to exports, even under their own prefix', async () => {
      await expect(
        db.asUser(userA).query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('exports', $1)`, [
          `${userA}/forged.csv`,
        ]),
      ).rejects.toThrow();
      const n = rows<{ n: number }>(
        await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'exports' AND name = $1`, [
          `${userA}/forged.csv`,
        ]),
      )[0].n;
      expect(n).toBe(0);
    });

    it('anon cannot write to exports', async () => {
      await expect(
        db.asAnon().query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('exports', $1)`, [
          `${userA}/anon.csv`,
        ]),
      ).rejects.toThrow();
    });

    it('service role can write to exports', async () => {
      await db
        .asService()
        .query(`INSERT INTO storage.objects (bucket_id, name) VALUES ('exports', $1)`, [`${userA}/service.csv`]);
      const n = rows<{ n: number }>(
        await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'exports' AND name = $1`, [
          `${userA}/service.csv`,
        ]),
      )[0].n;
      expect(n).toBe(1);
    });
  });

  describe('happy path', () => {
    it('returns product data, warranties and repairs', async () => {
      const res = await exportData(userA, [pA1]);
      expect(res).toMatchObject({ ok: true });
      expect(res.items).toHaveLength(1);
      const item = res.items[0] as Item;
      expect(item).toMatchObject({
        product_id: pA1,
        brand: 'Bosch',
        model: 'WAN28',
        serial_number: 'SN1',
        store_name: 'MediaMarkt',
        purchase_date: '2026-01-31',
        receipt_path: `${userA}/a1.jpg`,
      });
      expect(byType(item.warranties, 'statutory')).toMatchObject({
        type: 'statutory',
        period_months: 24,
        expiry_date: '2028-01-31',
        state: 'active',
      });
      expect(byType(item.warranties, 'commercial')).toMatchObject({
        type: 'commercial',
        period_months: 36,
        expiry_date: '2029-01-31',
        state: 'active',
        terms: 'Door-to-door',
      });
      expect(item.repairs).toHaveLength(2);
      expect(item.repairs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ repair_date: '2026-03-10', description: 'Pump', cost: 100.5, service_center: 'Serwis' }),
          expect.objectContaining({ repair_date: '2026-05-20', cost: 50 }),
        ]),
      );
    });

    it('returns null optional fields, no commercial warranty and empty repairs when absent', async () => {
      const res = await exportData(userA, [pA2]);
      expect(res).toMatchObject({ ok: true });
      const item = res.items[0] as Item;
      expect(item).toMatchObject({
        product_id: pA2,
        brand: 'Samsung',
        model: 'QE55',
        serial_number: null,
        store_name: null,
        purchase_date: '2025-08-31',
        receipt_path: `${userA}/a2.jpg`,
      });
      expect(byType(item.warranties, 'statutory')).toMatchObject({ expiry_date: '2027-08-31', state: 'active' });
      expect(byType(item.warranties, 'commercial')).toBeUndefined();
      expect(item.repairs).toEqual([]);
    });

    it('returns items in product_ids order', async () => {
      const res = await exportData(userA, [pA3, pA1, pA2]);
      expect(res).toMatchObject({ ok: true });
      expect((res.items as Item[]).map((i) => i.product_id)).toEqual([pA3, pA1, pA2]);
    });

    it('deduplicates product_ids keeping first occurrence order', async () => {
      const res = await exportData(userA, [pA2, pA1, pA2, pA1, pA2]);
      expect(res).toMatchObject({ ok: true });
      expect((res.items as Item[]).map((i) => i.product_id)).toEqual([pA2, pA1]);
    });

    it('computes warranty state from p_now (expiry day is active, next day expired, month-end clamping)', async () => {
      const onExpiry = await exportData(userA, [pA3], '2026-06-15T23:59:59Z');
      const itemOn = onExpiry.items[0] as Item;
      expect(byType(itemOn.warranties, 'statutory')).toMatchObject({ expiry_date: '2026-06-15', state: 'active' });
      expect(byType(itemOn.warranties, 'commercial')).toMatchObject({
        period_months: 6,
        expiry_date: '2024-12-15',
        state: 'expired',
      });

      const dayAfter = await exportData(userA, [pA3], '2026-06-16T00:00:00Z');
      expect(byType((dayAfter.items[0] as Item).warranties, 'statutory')).toMatchObject({
        expiry_date: '2026-06-15',
        state: 'expired',
      });

      const before = await exportData(userA, [pA3], '2024-12-15T12:00:00Z');
      expect(byType((before.items[0] as Item).warranties, 'commercial')).toMatchObject({ state: 'active' });
    });
  });

  describe('EXPORT_EMPTY', () => {
    it('empty list returns EXPORT_EMPTY and logs it under FLOW_6', async () => {
      const before = await logCount(userA, 'EXPORT_EMPTY');
      const res = await exportData(userA, []);
      expect(res).toMatchObject({ ok: false, code: 'EXPORT_EMPTY' });
      expect(await logCount(userA, 'EXPORT_EMPTY')).toBe(before + 1);
    });
  });

  describe('VALIDATION_ERROR', () => {
    it.each([
      ['zero', [0]],
      ['negative', [-1]],
      ['fraction', [1.5]],
      ['string', ['1']],
      ['null element', [null]],
      ['boolean', [true]],
      ['object', [{ id: 1 }]],
    ])('rejects a non positive-integer element (%s)', async (_label, ids) => {
      const before = await logCount(userA, 'VALIDATION_ERROR');
      const res = await exportData(userA, ids);
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(res.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'product_ids' })]));
      expect(await logCount(userA, 'VALIDATION_ERROR')).toBe(before + 1);
    });

    it('rejects an invalid element even when other ids are valid and owned', async () => {
      const res = await exportData(userA, [pA1, 0]);
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    });

    it.each([
      ['object', { ids: [1] }],
      ['string', JSON.stringify('abc')],
      ['number', 1],
    ])('rejects product_ids that is not an array (%s)', async (_label, ids) => {
      const res = await exportData(userA, ids);
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    });

    it('rejects more than 500 ids', async () => {
      const ids = Array.from({ length: 501 }, (_, i) => 1_000_000 + i);
      const res = await exportData(userA, ids);
      expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(res.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'product_ids' })]));
    });

    it('accepts exactly 500 ids (then checks ownership)', async () => {
      const ids = [pA1, ...Array.from({ length: 499 }, (_, i) => 1_000_000 + i)];
      const res = await exportData(userA, ids);
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });
  });

  describe('ownership', () => {
    it("another user's product gives PRODUCT_NOT_FOUND and is logged", async () => {
      const before = await logCount(userA, 'PRODUCT_NOT_FOUND');
      const res = await exportData(userA, [pB1]);
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(res.items).toBeUndefined();
      expect(await logCount(userA, 'PRODUCT_NOT_FOUND')).toBe(before + 1);
    });

    it("mixing own and another user's product gives PRODUCT_NOT_FOUND without data", async () => {
      const res = await exportData(userA, [pA1, pB1]);
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(res.items).toBeUndefined();
    });

    it('nonexistent product gives PRODUCT_NOT_FOUND', async () => {
      const res = await exportData(userA, [pA1, 987654321]);
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });

    it('the owner can export the same product', async () => {
      const res = await exportData(userB, [pB1]);
      expect(res).toMatchObject({ ok: true });
      expect(res.items[0]).toMatchObject({ product_id: pB1, brand: 'Sony' });
    });
  });

  describe('authentication', () => {
    it('anon gets UNAUTHENTICATED or is denied, never data', async () => {
      const res = await db
        .asAnon()
        .rpc('get_export_data', { p_product_ids: [pA1], p_now: NOW })
        .catch(() => ({ ok: false, code: 'DENIED' }));
      expect(res.ok).toBe(false);
      expect(['UNAUTHENTICATED', 'DENIED']).toContain(res.code);
      expect((res as { items?: unknown }).items).toBeUndefined();
    });
  });
});
