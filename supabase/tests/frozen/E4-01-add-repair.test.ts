import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';
const PURCHASE = '2026-01-15';

type RepairRow = {
  product_id: number;
  repair_date: string;
  description: string | null;
  cost: string | null;
  service_center: string | null;
  has_created_at: boolean;
};

describe('E4-01 add_repair', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let productA: number;
  let productB: number;

  const register = async (uid: string, purchaseDate = PURCHASE, now = NOW) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: purchaseDate, receipt_path: `${uid}/r.jpg` },
      p_now: now,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const add = (uid: string, productId: number, p: Record<string, unknown>, now = NOW) =>
    db.asUser(uid).rpc('add_repair', { p_product_id: productId, p, p_now: now });

  const repairRow = async (id: number) =>
    rows<RepairRow>(
      await db.query(
        `SELECT product_id::int AS product_id, repair_date::text AS repair_date, description,
                cost::text AS cost, service_center, created_at IS NOT NULL AS has_created_at
         FROM public.repair_history WHERE repair_id = $1`,
        [id],
      ),
    )[0];

  const repairCount = async (productId: number) =>
    rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.repair_history WHERE product_id = $1`, [productId]),
    )[0].n;

  const logCount = async (uid: string | null, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id IS NOT DISTINCT FROM $1::uuid AND flow = 'FLOW_5' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  const totalLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  const fieldNames = (res: { fields?: { field: string }[] }) => (res.fields ?? []).map((f) => f.field);

  const expectOk = async (productId: number, p: Record<string, unknown>, now = NOW, uid = userA) => {
    const res = await add(uid, productId, p, now);
    expect(res).toMatchObject({ ok: true, repair_id: expect.any(Number) });
    return res.repair_id as number;
  };

  const expectInvalid = async (p: Record<string, unknown>, field: string, now = NOW, productId = productA) => {
    const before = await repairCount(productId);
    const logs = await logCount(userA, 'VALIDATION_ERROR');
    const res = await add(userA, productId, p, now);
    expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(Array.isArray(res.fields)).toBe(true);
    expect(fieldNames(res)).toContain(field);
    expect(res.repair_id ?? null).toBeNull();
    expect(await repairCount(productId)).toBe(before);
    expect(await logCount(userA, 'VALIDATION_ERROR')).toBe(logs + 1);
    return res;
  };

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
    productA = await register(userA);
    productB = await register(userB);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  describe('happy path', () => {
    it('stores a full repair and returns its repair_id', async () => {
      const id = await expectOk(productA, {
        repair_date: '2026-03-10',
        description: 'Replaced the drain pump',
        cost: 249.99,
        service_center: 'Bosch Service Warszawa',
      });
      expect(await repairRow(id)).toMatchObject({
        product_id: productA,
        repair_date: '2026-03-10',
        description: 'Replaced the drain pump',
        cost: '249.99',
        service_center: 'Bosch Service Warszawa',
        has_created_at: true,
      });
    });

    it('accepts only repair_date; optional fields are stored as null', async () => {
      const id = await expectOk(productA, { repair_date: '2026-04-01' });
      expect(await repairRow(id)).toMatchObject({
        repair_date: '2026-04-01',
        description: null,
        cost: null,
        service_center: null,
      });
    });

    it('accepts explicit nulls in optional fields', async () => {
      const id = await expectOk(productA, {
        repair_date: '2026-04-02',
        description: null,
        cost: null,
        service_center: null,
      });
      expect(await repairRow(id)).toMatchObject({ description: null, cost: null, service_center: null });
    });

    it('returns distinct repair ids for consecutive repairs on the same day', async () => {
      const a = await expectOk(productA, { repair_date: '2026-04-03' });
      const b = await expectOk(productA, { repair_date: '2026-04-03' });
      expect(a).not.toBe(b);
    });
  });

  describe('repair_date', () => {
    it('accepts today (UTC)', async () => {
      const id = await expectOk(productA, { repair_date: '2026-06-15' });
      expect((await repairRow(id)).repair_date).toBe('2026-06-15');
    });

    it('accepts today + 1 day', async () => {
      await expectOk(productA, { repair_date: '2026-06-16' });
    });

    it('rejects today + 2 days', async () => {
      await expectInvalid({ repair_date: '2026-06-17' }, 'repair_date');
    });

    it('uses the UTC day of p_now late in the day', async () => {
      const late = '2026-06-15T23:59:59Z';
      await expectOk(productA, { repair_date: '2026-06-16' }, late);
      await expectInvalid({ repair_date: '2026-06-17' }, 'repair_date', late);
    });

    it('rolls over at UTC midnight', async () => {
      await expectOk(productA, { repair_date: '2026-06-17' }, '2026-06-16T00:00:00Z');
    });

    it('accepts the purchase date itself', async () => {
      await expectOk(productA, { repair_date: PURCHASE });
    });

    it('rejects a date one day before the purchase date', async () => {
      await expectInvalid({ repair_date: '2026-01-14' }, 'repair_date');
    });

    it('accepts a repair on a product purchased tomorrow only on that date', async () => {
      const p = await register(userA, '2026-06-16');
      await expectOk(p, { repair_date: '2026-06-16' });
      await expectInvalid({ repair_date: '2026-06-15' }, 'repair_date', NOW, p);
    });

    it('accepts a leap day and rejects a non-existent leap day', async () => {
      const p = await register(userA, '2024-02-10', '2024-03-01T10:00:00Z');
      await expectOk(p, { repair_date: '2024-02-29' }, '2024-03-01T10:00:00Z');
      await expectInvalid({ repair_date: '2023-02-29' }, 'repair_date', '2024-03-01T10:00:00Z', p);
    });

    it.each([
      ['missing', {}],
      ['null', { repair_date: null }],
      ['empty string', { repair_date: '' }],
      ['wrong format', { repair_date: '15.03.2026' }],
      ['not zero padded', { repair_date: '2026-3-5' }],
      ['impossible date', { repair_date: '2026-04-31' }],
      ['timestamp', { repair_date: '2026-03-05T10:00:00Z' }],
      ['number', { repair_date: 20260305 }],
    ])('rejects repair_date: %s', async (_label, p) => {
      await expectInvalid(p as Record<string, unknown>, 'repair_date');
    });
  });

  describe('cost', () => {
    it.each([
      [0, '0.00'],
      [0.01, '0.01'],
      [12.5, '12.50'],
      [100, '100.00'],
      [9999999.99, '9999999.99'],
    ])('accepts cost %s', async (cost, stored) => {
      const id = await expectOk(productA, { repair_date: '2026-05-01', cost });
      expect((await repairRow(id)).cost).toBe(stored);
    });

    it.each([
      ['negative', -0.01],
      ['negative integer', -1],
      ['above maximum', 10000000],
      ['just above maximum', 9999999.991],
      ['three decimals', 12.345],
      ['numeric string', '12.50'],
      ['integer string', '100'],
      ['boolean', true],
      ['object', { amount: 10 }],
    ])('rejects cost: %s', async (_label, cost) => {
      await expectInvalid({ repair_date: '2026-05-01', cost }, 'cost');
    });
  });

  describe('text fields', () => {
    it('accepts description of 2000 characters and rejects 2001', async () => {
      const id = await expectOk(productA, { repair_date: '2026-05-02', description: 'd'.repeat(2000) });
      expect((await repairRow(id)).description).toHaveLength(2000);
      await expectInvalid({ repair_date: '2026-05-02', description: 'd'.repeat(2001) }, 'description');
    });

    it('accepts service_center of 255 characters and rejects 256', async () => {
      const id = await expectOk(productA, { repair_date: '2026-05-03', service_center: 's'.repeat(255) });
      expect((await repairRow(id)).service_center).toHaveLength(255);
      await expectInvalid({ repair_date: '2026-05-03', service_center: 's'.repeat(256) }, 'service_center');
    });

    it('counts characters, not bytes, for the description limit', async () => {
      await expectOk(productA, { repair_date: '2026-05-04', description: 'ż'.repeat(2000) });
    });

    it('reports every invalid field at once', async () => {
      const res = await expectInvalid(
        { repair_date: '2026-06-30', cost: -5, description: 'x'.repeat(2001), service_center: 'y'.repeat(256) },
        'repair_date',
      );
      expect(fieldNames(res)).toEqual(expect.arrayContaining(['repair_date', 'cost', 'description', 'service_center']));
    });
  });

  describe('product ownership', () => {
    it("returns PRODUCT_NOT_FOUND for another user's product and writes nothing", async () => {
      const before = await repairCount(productB);
      const logs = await logCount(userA, 'PRODUCT_NOT_FOUND');
      const res = await add(userA, productB, { repair_date: '2026-03-01', cost: 10 });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
      expect(res.repair_id ?? null).toBeNull();
      expect(await repairCount(productB)).toBe(before);
      expect(await logCount(userA, 'PRODUCT_NOT_FOUND')).toBe(logs + 1);
    });

    it("does not reveal the other product's purchase date", async () => {
      const res = await add(userA, productB, { repair_date: '2025-12-01' });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });

    it('returns PRODUCT_NOT_FOUND for a non-existent product', async () => {
      const res = await add(userA, 987654321, { repair_date: '2026-03-01' });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });

    it('returns PRODUCT_NOT_FOUND for a deleted product', async () => {
      const p = await register(userA);
      expect(await db.asUser(userA).rpc('delete_product', { p_product_id: p })).toMatchObject({ ok: true });
      const res = await add(userA, p, { repair_date: '2026-03-01' });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });

    it('the owner of the other product can still add a repair to it', async () => {
      const id = await expectOk(productB, { repair_date: '2026-03-01' }, NOW, userB);
      expect((await repairRow(id)).product_id).toBe(productB);
    });
  });

  describe('session and unexpected errors', () => {
    it('without a session returns UNAUTHENTICATED, writes nothing and logs nothing', async () => {
      const before = await repairCount(productA);
      const logs = await totalLogs();
      const res = await db.asAnon().rpc('add_repair', {
        p_product_id: productA,
        p: { repair_date: '2026-03-01' },
        p_now: NOW,
      });
      expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(await repairCount(productA)).toBe(before);
      expect(await totalLogs()).toBe(logs);
    });

    it('unexpected database error returns DB_ERROR, logs FLOW_5 and stores nothing', async () => {
      await db.query(`
        CREATE OR REPLACE FUNCTION public.e4_01_fail_insert() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'simulated failure'; END $$
      `);
      await db.query(`
        CREATE TRIGGER e4_01_fail_insert BEFORE INSERT ON public.repair_history
          FOR EACH ROW EXECUTE FUNCTION public.e4_01_fail_insert()
      `);
      try {
        const before = await repairCount(productA);
        const logs = await logCount(userA, 'DB_ERROR');
        const res = await add(userA, productA, { repair_date: '2026-03-01', cost: 10 });
        expect(res).toMatchObject({ ok: false, code: 'DB_ERROR' });
        expect(res.repair_id ?? null).toBeNull();
        expect(await repairCount(productA)).toBe(before);
        expect(await logCount(userA, 'DB_ERROR')).toBe(logs + 1);
      } finally {
        await db.query(`DROP TRIGGER IF EXISTS e4_01_fail_insert ON public.repair_history`);
      }

      await expectOk(productA, { repair_date: '2026-03-01', cost: 10 });
    });
  });
});
