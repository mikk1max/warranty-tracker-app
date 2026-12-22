import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Warranty = { type: string; expiry_date: string };

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

// statutory and commercial (24 months) from 2024-02-29 both expire 2026-02-28, 18 days after NOW
const NOW = '2026-02-10T09:00:00Z';
const LEAP = '2024-02-29';

const byType = (ws: Warranty[] | undefined, type: string) => (ws ?? []).find((w) => w.type === type);

describe('E3-05 update_product deletes reminder logs when expiry_date changes', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeEach(async () => {
    db = await createTestDb({ until: '20260701000004' });
    userA = await db.createUser('e3-05a@example.com');
    userB = await db.createUser('e3-05b@example.com');
  }, 60_000);

  afterEach(async () => {
    await db?.close();
  });

  const register = async (uid: string, extra: Record<string, unknown> = {}) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', receipt_path: `${uid}/r.jpg`, purchase_date: LEAP, ...extra },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const claim = () => db.asService().query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz)`, [NOW]);

  const logsByType = async (productId: number) => {
    const r = rows<{ type: string; n: number }>(
      await db.query(
        `SELECT w.type::text AS type, count(l.notification_id)::int AS n
         FROM public.warranty_records w
         LEFT JOIN public.notification_logs l ON l.warranty_id = w.warranty_id
         WHERE w.product_id = $1
         GROUP BY w.type`,
        [productId],
      ),
    );
    return Object.fromEntries(r.map((x) => [x.type, x.n])) as Record<string, number>;
  };

  const totalLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.notification_logs`))[0].n;

  const update = (uid: string, id: number, p: Record<string, unknown>) =>
    db.asUser(uid).rpc('update_product', { p_product_id: id, p, p_now: NOW });

  // product with both warranties and one pending log on each
  const withLogs = async (uid = userA) => {
    const id = await register(uid, { commercial_period_months: 24 });
    await claim();
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
    return id;
  };

  it('changing purchase_date so both expiry dates change deletes the logs of both warranties', async () => {
    const id = await withLogs();
    const res = await update(userA, id, { purchase_date: '2024-02-27' });
    expect(res).toMatchObject({ ok: true });
    expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2026-02-27' });
    expect(byType(res.warranties, 'commercial')).toMatchObject({ expiry_date: '2026-02-27' });
    expect(await logsByType(id)).toMatchObject({ statutory: 0, commercial: 0 });
  });

  it('changing purchase_date with the same clamped expiry_date keeps the logs', async () => {
    const id = await withLogs();
    const res = await update(userA, id, { purchase_date: '2024-02-28' });
    expect(res).toMatchObject({ ok: true });
    expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2026-02-28' });
    expect(byType(res.warranties, 'commercial')).toMatchObject({ expiry_date: '2026-02-28' });
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
  });

  it('changing commercial_period_months deletes only the commercial logs', async () => {
    const id = await withLogs();
    const res = await update(userA, id, { commercial_period_months: 36 });
    expect(res).toMatchObject({ ok: true });
    expect(byType(res.warranties, 'commercial')).toMatchObject({ expiry_date: '2027-02-28' });
    expect(byType(res.warranties, 'statutory')).toMatchObject({ expiry_date: '2026-02-28' });
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 0 });
  });

  it('setting the same commercial_period_months keeps the logs', async () => {
    const id = await withLogs();
    expect(await update(userA, id, { commercial_period_months: 24 })).toMatchObject({ ok: true });
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
  });

  it('removing the commercial warranty removes its logs and keeps the statutory ones', async () => {
    const id = await withLogs();
    const before = await totalLogs();
    const res = await update(userA, id, { commercial_period_months: null });
    expect(res).toMatchObject({ ok: true });
    expect(byType(res.warranties, 'commercial')).toBeUndefined();
    const logs = await logsByType(id);
    expect(logs).toMatchObject({ statutory: 1 });
    expect(logs.commercial).toBeUndefined();
    expect(await totalLogs()).toBe(before - 1);
  });

  it('editing only text fields keeps the logs', async () => {
    const id = await withLogs();
    expect(await update(userA, id, { brand: 'Siemens', store_name: 'Shop' })).toMatchObject({ ok: true });
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
  });

  it('a changed expiry date gets a new log at the next claim', async () => {
    const id = await withLogs();
    expect(await update(userA, id, { purchase_date: '2024-02-27' })).toMatchObject({ ok: true });
    expect(await logsByType(id)).toMatchObject({ statutory: 0, commercial: 0 });
    await claim();
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
  });

  it("only the edited product's logs are deleted", async () => {
    const id = await withLogs();
    const other = await register(userA, { commercial_period_months: 24 });
    const foreign = await register(userB, { commercial_period_months: 24 });
    await claim();
    expect(await update(userA, id, { purchase_date: '2024-02-27' })).toMatchObject({ ok: true });
    expect(await logsByType(id)).toMatchObject({ statutory: 0, commercial: 0 });
    expect(await logsByType(other)).toMatchObject({ statutory: 1, commercial: 1 });
    expect(await logsByType(foreign)).toMatchObject({ statutory: 1, commercial: 1 });
  });

  it("another user's product gives PRODUCT_NOT_FOUND and its logs stay", async () => {
    const id = await withLogs(userA);
    const res = await update(userB, id, { purchase_date: '2024-02-27' });
    expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
  });

  it('a validation error keeps the logs', async () => {
    const id = await withLogs();
    const res = await update(userA, id, { purchase_date: '2024-02-27', brand: '' });
    expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
  });

  it('a database failure while writing warranties rolls back the log deletion', async () => {
    const id = await withLogs();
    await db.query(`
      CREATE OR REPLACE FUNCTION public.e3_05_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated failure'; END $$`);
    await db.query(`
      CREATE TRIGGER e3_05_fail_warranty BEFORE INSERT OR UPDATE OR DELETE ON public.warranty_records
        FOR EACH ROW EXECUTE FUNCTION public.e3_05_fail()`);
    try {
      const res = await update(userA, id, { purchase_date: '2024-02-27' });
      expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
      expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS e3_05_fail_warranty ON public.warranty_records`);
    }
  });

  it('a database failure while deleting logs rolls back the warranty change', async () => {
    const id = await withLogs();
    await db.query(`
      CREATE OR REPLACE FUNCTION public.e3_05_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'simulated failure'; END $$`);
    await db.query(`
      CREATE TRIGGER e3_05_fail_logs BEFORE DELETE ON public.notification_logs
        FOR EACH ROW EXECUTE FUNCTION public.e3_05_fail()`);
    try {
      const res = await update(userA, id, { purchase_date: '2024-02-27' });
      expect(res).toMatchObject({ ok: false, code: 'TRANSACTION_FAILED' });
      expect(await logsByType(id)).toMatchObject({ statutory: 1, commercial: 1 });
    } finally {
      await db.query(`DROP TRIGGER IF EXISTS e3_05_fail_logs ON public.notification_logs`);
    }
    const got = await db.asUser(userA).rpc('get_product', { p_product_id: id, p_now: NOW });
    expect(got).toMatchObject({ ok: true, product: { purchase_date: LEAP } });
    expect(byType(got.product.warranties, 'statutory')).toMatchObject({ expiry_date: '2026-02-28' });
    expect(byType(got.product.warranties, 'commercial')).toMatchObject({ expiry_date: '2026-02-28' });
  });
});
