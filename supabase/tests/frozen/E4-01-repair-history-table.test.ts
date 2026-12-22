import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

const rejects = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

const swallow = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
  } catch {
    // permission errors are an acceptable outcome
  }
};

describe('E4-01 migration', () => {
  it('20260701000005 can be applied on top of the notifications migration', async () => {
    const db = await createTestDb({ until: '20260701000004' });
    try {
      const applied = await db.migrate({ until: '20260701000005' });
      expect(applied).toEqual(expect.arrayContaining(['20260701000005']));
      const t = rows<{ n: number }>(
        await db.query(
          `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = 'repair_history'`,
        ),
      );
      expect(t[0].n).toBe(1);
    } finally {
      await db.close();
    }
  }, 60_000);
});

describe('E4-01 repair_history table', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let productA: number;
  let productB: number;

  const register = async (uid: string) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: '2026-01-15', receipt_path: `${uid}/r.jpg` },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const addRepair = async (uid: string, productId: number, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('add_repair', { p_product_id: productId, p, p_now: NOW });
    expect(res).toMatchObject({ ok: true, repair_id: expect.any(Number) });
    return res.repair_id as number;
  };

  const repairCount = async (productId: number) =>
    rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.repair_history WHERE product_id = $1`, [productId]),
    )[0].n;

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

  it('has the required columns with the right types', async () => {
    const cols = rows<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      is_identity: string;
      numeric_precision: number | null;
      numeric_scale: number | null;
    }>(
      await db.query(
        `SELECT column_name::text AS column_name, data_type::text AS data_type,
                is_nullable::text AS is_nullable, is_identity::text AS is_identity,
                numeric_precision::int AS numeric_precision, numeric_scale::int AS numeric_scale
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'repair_history'`,
      ),
    );
    const col = (name: string) => cols.find((c) => c.column_name === name);
    expect(col('repair_id')).toMatchObject({ data_type: 'bigint', is_identity: 'YES', is_nullable: 'NO' });
    expect(col('product_id')).toMatchObject({ data_type: 'bigint', is_nullable: 'NO' });
    expect(col('repair_date')).toMatchObject({ data_type: 'date', is_nullable: 'NO' });
    expect(col('description')).toBeDefined();
    expect(col('cost')).toMatchObject({ data_type: 'numeric', numeric_precision: 10, numeric_scale: 2 });
    expect(col('service_center')).toBeDefined();
    expect(col('created_at')).toMatchObject({ data_type: 'timestamp with time zone' });
  });

  it('has RLS enabled and a cascading foreign key to products', async () => {
    const rls = rows<{ on: boolean }>(
      await db.query(
        `SELECT relrowsecurity AS on FROM pg_class
         WHERE oid = 'public.repair_history'::regclass`,
      ),
    );
    expect(rls[0].on).toBe(true);
    const fk = rows<{ target: string; del: string }>(
      await db.query(
        `SELECT confrelid::regclass::text AS target, confdeltype::text AS del FROM pg_constraint
         WHERE conrelid = 'public.repair_history'::regclass AND contype = 'f'`,
      ),
    );
    expect(fk).toEqual(expect.arrayContaining([expect.objectContaining({ del: 'c' })]));
    expect(fk.some((f) => f.del === 'c' && /products$/.test(f.target))).toBe(true);
  });

  it('rejects a negative cost at the table level', async () => {
    expect(
      await rejects(() =>
        db.query(
          `INSERT INTO public.repair_history (product_id, repair_date, cost) VALUES ($1, '2026-02-01', -1)`,
          [productA],
        ),
      ),
    ).toBe(true);
    expect(await repairCount(productA)).toBe(0);
  });

  it('owner sees own repairs; another user and anon see none', async () => {
    const id = await addRepair(userA, productA, { repair_date: '2026-03-01', description: 'Pump replaced' });
    const own = rows<{ repair_id: number }>(
      await db.asUser(userA).query(`SELECT repair_id::int AS repair_id FROM public.repair_history`),
    );
    expect(own.map((r) => r.repair_id)).toContain(id);

    const other = rows<{ repair_id: number }>(
      await db.asUser(userB).query(`SELECT repair_id::int AS repair_id FROM public.repair_history WHERE repair_id = $1`, [id]),
    );
    expect(other).toHaveLength(0);

    let anonRows: unknown[] = [];
    await swallow(async () => {
      anonRows = rows(await db.asAnon().query(`SELECT * FROM public.repair_history`));
    });
    expect(anonRows).toHaveLength(0);
  });

  it("another user cannot update, delete or insert repairs for someone else's product", async () => {
    const id = await addRepair(userA, productA, { repair_date: '2026-03-02', description: 'Original' });

    await swallow(() =>
      db.asUser(userB).query(`UPDATE public.repair_history SET description = 'hacked' WHERE repair_id = $1`, [id]),
    );
    await swallow(() => db.asUser(userB).query(`DELETE FROM public.repair_history WHERE repair_id = $1`, [id]));
    const after = rows<{ description: string }>(
      await db.query(`SELECT description FROM public.repair_history WHERE repair_id = $1`, [id]),
    );
    expect(after).toHaveLength(1);
    expect(after[0].description).toBe('Original');

    const before = await repairCount(productA);
    await swallow(() =>
      db
        .asUser(userB)
        .query(`INSERT INTO public.repair_history (product_id, repair_date) VALUES ($1, '2026-03-03')`, [productA]),
    );
    expect(await repairCount(productA)).toBe(before);
  });

  it('deleting the product cascades to its repairs', async () => {
    const extra = await register(userB);
    await addRepair(userB, extra, { repair_date: '2026-02-01' });
    await addRepair(userB, extra, { repair_date: '2026-02-02', cost: 10 });
    expect(await repairCount(extra)).toBe(2);
    const del = await db.asUser(userB).rpc('delete_product', { p_product_id: extra });
    expect(del).toMatchObject({ ok: true });
    expect(await repairCount(extra)).toBe(0);
    expect(productB).toEqual(expect.any(Number));
  });
});
