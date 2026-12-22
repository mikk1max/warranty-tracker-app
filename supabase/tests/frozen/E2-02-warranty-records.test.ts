import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type WarrantyRow = {
  warranty_id: number;
  product_id: number;
  type: string;
  period_months: number;
  expiry_date: string;
  terms: string | null;
};
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

const base = (uid: string, over: Record<string, unknown> = {}) => ({
  brand: 'Bosch',
  model: 'Serie 6',
  purchase_date: '2026-01-15',
  receipt_path: `${uid}/receipt.jpg`,
  ...over,
});

const warrantyRows = async (db: Db, productId: number) =>
  rows<WarrantyRow>(
    await db.query(
      `SELECT warranty_id::int AS warranty_id, product_id::int AS product_id, type, period_months,
              to_char(expiry_date, 'YYYY-MM-DD') AS expiry_date, terms
       FROM public.warranty_records WHERE product_id = $1`,
      [productId],
    ),
  );

const rejects = async (fn: () => Promise<unknown>) => {
  let failed = false;
  try {
    await fn();
  } catch {
    failed = true;
  }
  return failed;
};

describe('E2-02 migration: statutory warranty for existing products', () => {
  let db: Db;

  beforeAll(async () => {
    db = await createTestDb({ until: '20260701000002' });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('creates a 24-month statutory record with expiry = purchase_date + 24 months for every product', async () => {
    const userA = await db.createUser('old-a@example.com');
    const userB = await db.createUser('old-b@example.com');

    const register = async (uid: string, over: Record<string, unknown>) => {
      const res = await db.asUser(uid).rpc('register_product', { p: base(uid, over), p_now: NOW });
      expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
      return res.product_id as number;
    };

    const p1 = await register(userA, { purchase_date: '2026-01-15' });
    const p2 = await register(userA, { purchase_date: '2024-02-29' });
    const p3 = await register(userB, { purchase_date: '2025-08-31' });
    const p4 = await register(userB, { purchase_date: '2006-06-15' });

    await db.migrate();

    const expected: Array<[number, string]> = [
      [p1, '2028-01-15'],
      [p2, '2026-02-28'],
      [p3, '2027-08-31'],
      [p4, '2008-06-15'],
    ];
    for (const [id, expiry] of expected) {
      const stored = await warrantyRows(db, id);
      const statutory = stored.filter((w) => w.type === 'statutory');
      expect(statutory).toHaveLength(1);
      expect(statutory[0]).toMatchObject({ product_id: id, period_months: 24, expiry_date: expiry, terms: null });
      expect(stored.filter((w) => w.type === 'commercial')).toHaveLength(0);
    }

    const seenByA = rows<{ product_id: number }>(
      await db.asUser(userA).query(`SELECT product_id::int AS product_id FROM public.warranty_records`),
    ).map((r) => r.product_id);
    expect(seenByA).toEqual(expect.arrayContaining([p1, p2]));
    expect(seenByA).not.toContain(p3);
    expect(seenByA).not.toContain(p4);
  }, 60_000);

  it('after the migration, new products get warranties from register_product', async () => {
    const user = await db.createUser('new@example.com');
    const res = await db.asUser(user).rpc('register_product', { p: base(user), p_now: NOW });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    const stored = await warrantyRows(db, res.product_id);
    expect(stored.filter((w) => w.type === 'statutory')).toHaveLength(1);
  });
});

describe('E2-02 warranty_records table', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const register = async (uid: string, over: Record<string, unknown> = {}) => {
    const res = await db.asUser(uid).rpc('register_product', { p: base(uid, over), p_now: NOW });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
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

  describe('schema', () => {
    it('has the expected columns and types', async () => {
      const cols = rows<{ column_name: string; data_type: string; is_nullable: string }>(
        await db.query(
          `SELECT column_name, data_type, is_nullable FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'warranty_records'`,
        ),
      );
      const col = (name: string) => cols.find((c) => c.column_name === name);
      expect(col('warranty_id')).toMatchObject({ data_type: 'bigint', is_nullable: 'NO' });
      expect(col('product_id')).toMatchObject({ data_type: 'bigint', is_nullable: 'NO' });
      expect(col('type')).toMatchObject({ is_nullable: 'NO' });
      expect(col('period_months')).toMatchObject({ is_nullable: 'NO' });
      expect(col('expiry_date')).toMatchObject({ data_type: 'date', is_nullable: 'NO' });
      expect(col('terms')).toMatchObject({ is_nullable: 'YES' });
    });

    it('warranty_id is an identity column', async () => {
      const r = rows<{ is_identity: string }>(
        await db.query(
          `SELECT is_identity FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'warranty_records' AND column_name = 'warranty_id'`,
        ),
      );
      expect(r[0]).toMatchObject({ is_identity: 'YES' });
    });

    it('row level security is enabled', async () => {
      const r = rows<{ relrowsecurity: boolean }>(
        await db.query(
          `SELECT c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relname = 'warranty_records'`,
        ),
      );
      expect(r[0]).toMatchObject({ relrowsecurity: true });
    });
  });

  describe('constraints', () => {
    let productId: number;

    beforeAll(async () => {
      productId = await register(userA, { brand: 'Constraints' });
    });

    const insert = (type: string, period: number, terms: string | null = null, pid?: number) =>
      db.query(
        `INSERT INTO public.warranty_records (product_id, type, period_months, expiry_date, terms)
         VALUES ($1, $2, $3, DATE '2027-01-15', $4)`,
        [pid ?? productId, type, period, terms],
      );

    it('rejects an unknown type', async () => {
      expect(await rejects(() => insert('extended', 12))).toBe(true);
    });

    it('rejects commercial period 0 and 121', async () => {
      expect(await rejects(() => insert('commercial', 0))).toBe(true);
      expect(await rejects(() => insert('commercial', 121))).toBe(true);
    });

    it('rejects statutory with a period other than 24 or with terms', async () => {
      const other = await register(userA, { brand: 'Statutory checks' });
      await db.query(`DELETE FROM public.warranty_records WHERE product_id = $1`, [other]);
      expect(await rejects(() => insert('statutory', 12, null, other))).toBe(true);
      expect(await rejects(() => insert('statutory', 24, 'terms', other))).toBe(true);
    });

    it('rejects a second record of the same type for one product', async () => {
      expect(await rejects(() => insert('statutory', 24))).toBe(true);
    });

    it('rejects a record for a missing product', async () => {
      expect(await rejects(() => insert('commercial', 12, null, 987654321))).toBe(true);
    });

    it('accepts a commercial record with 120 months and terms', async () => {
      expect(await rejects(() => insert('commercial', 120, 'Full cover'))).toBe(false);
      expect((await warrantyRows(db, productId)).map((w) => w.type).sort()).toEqual(['commercial', 'statutory']);
    });
  });

  describe('cascade', () => {
    it('deleting the product deletes its warranty records', async () => {
      const id = await register(userA, { brand: 'Cascade', commercial_period_months: 12 });
      expect(await warrantyRows(db, id)).toHaveLength(2);
      const res = await db.asUser(userA).rpc('delete_product', { p_product_id: id });
      expect(res).toMatchObject({ ok: true });
      expect(await warrantyRows(db, id)).toHaveLength(0);
    });
  });

  describe('RLS through the product owner', () => {
    let productA: number;
    let productB: number;

    beforeAll(async () => {
      productA = await register(userA, { brand: 'Owned by A', commercial_period_months: 12 });
      productB = await register(userB, { brand: 'Owned by B' });
    });

    it('owner sees own records, another user sees none of them', async () => {
      const ownA = rows(
        await db.asUser(userA).query(`SELECT warranty_id FROM public.warranty_records WHERE product_id = $1`, [productA]),
      );
      expect(ownA).toHaveLength(2);
      const bSeesA = rows(
        await db.asUser(userB).query(`SELECT warranty_id FROM public.warranty_records WHERE product_id = $1`, [productA]),
      );
      expect(bSeesA).toHaveLength(0);

      const allSeenByB = rows<{ product_id: number }>(
        await db.asUser(userB).query(`SELECT product_id::int AS product_id FROM public.warranty_records`),
      );
      expect(allSeenByB.length).toBeGreaterThan(0);
      expect(allSeenByB.every((r) => r.product_id !== productA)).toBe(true);
      expect(allSeenByB.map((r) => r.product_id)).toContain(productB);
    });

    it("another user cannot update or delete the owner's records", async () => {
      const before = await warrantyRows(db, productA);
      await rejects(() =>
        db
          .asUser(userB)
          .query(`UPDATE public.warranty_records SET expiry_date = DATE '2099-01-01' WHERE product_id = $1`, [productA]),
      );
      await rejects(() =>
        db.asUser(userB).query(`DELETE FROM public.warranty_records WHERE product_id = $1`, [productA]),
      );
      const after = await warrantyRows(db, productA);
      expect(after).toHaveLength(before.length);
      for (const w of before) {
        expect(after.find((a) => a.warranty_id === w.warranty_id)).toMatchObject({ expiry_date: w.expiry_date });
      }
    });

    it("another user cannot insert a record for the owner's product", async () => {
      const failed = await rejects(() =>
        db.asUser(userA).query(
          `INSERT INTO public.warranty_records (product_id, type, period_months, expiry_date)
           VALUES ($1, 'commercial', 12, DATE '2027-01-15')`,
          [productB],
        ),
      );
      expect(failed).toBe(true);
      expect((await warrantyRows(db, productB)).filter((w) => w.type === 'commercial')).toHaveLength(0);
    });

    it('anon sees no warranty records', async () => {
      let seen: unknown[] = [];
      try {
        seen = rows(await db.asAnon().query(`SELECT warranty_id FROM public.warranty_records`));
      } catch {
        seen = [];
      }
      expect(seen).toHaveLength(0);
    });
  });
});
