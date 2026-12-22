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

const columns = async (db: Db, table: string) =>
  rows<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>(
    await db.query(
      `SELECT column_name::text AS column_name, data_type::text AS data_type,
              is_nullable::text AS is_nullable, column_default::text AS column_default
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    ),
  );

describe('E3-01 migration', () => {
  it('20260701000004 can be applied on top of the warranties migration', async () => {
    const db = await createTestDb({ until: '20260701000003' });
    try {
      const applied = await db.migrate({ until: '20260701000004' });
      expect(applied).toEqual(expect.arrayContaining(['20260701000004']));
      const t = rows<{ n: number }>(
        await db.query(
          `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name IN ('devices', 'notification_logs')`,
        ),
      );
      expect(t[0].n).toBe(2);
    } finally {
      await db.close();
    }
  }, 60_000);
});

describe('E3-01 devices and notification_logs', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let productA: number;
  let productB: number;
  let warrantyA: number;
  let warrantyB: number;

  const register = async (uid: string) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: '2026-01-15', receipt_path: `${uid}/r.jpg` },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const statutoryId = async (productId: number) =>
    rows<{ id: number }>(
      await db.query(
        `SELECT warranty_id::int AS id FROM public.warranty_records WHERE product_id = $1 AND type = 'statutory'`,
        [productId],
      ),
    )[0].id;

  const insertLog = (warrantyId: number, threshold: number, extra = '') =>
    db.query(
      `INSERT INTO public.notification_logs (warranty_id, threshold_days${extra ? ', status' : ''})
       VALUES ($1, $2${extra ? ', $3' : ''})`,
      extra ? [warrantyId, threshold, extra] : [warrantyId, threshold],
    );

  const logCount = async (warrantyId: number) =>
    rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.notification_logs WHERE warranty_id = $1`, [warrantyId]),
    )[0].n;

  beforeAll(async () => {
    db = await createTestDb({ until: '20260701000004' });
    userA = await db.createUser('e3a@example.com');
    userB = await db.createUser('e3b@example.com');
    productA = await register(userA);
    productB = await register(userB);
    warrantyA = await statutoryId(productA);
    warrantyB = await statutoryId(productB);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('devices has the expected columns', async () => {
    const cols = await columns(db, 'devices');
    const by = (n: string) => cols.find((c) => c.column_name === n);
    expect(by('device_id')).toMatchObject({ data_type: 'bigint', is_nullable: 'NO' });
    expect(by('user_id')).toMatchObject({ data_type: 'uuid', is_nullable: 'NO' });
    expect(by('user_id')?.column_default ?? '').toContain('auth.uid()');
    expect(by('push_token')).toMatchObject({ is_nullable: 'NO' });
    expect(by('platform')).toMatchObject({ is_nullable: 'NO' });
    expect(by('created_at')).toMatchObject({ data_type: 'timestamp with time zone' });
  });

  it('notification_logs has the expected columns', async () => {
    const cols = await columns(db, 'notification_logs');
    const by = (n: string) => cols.find((c) => c.column_name === n);
    expect(by('notification_id')).toMatchObject({ data_type: 'bigint', is_nullable: 'NO' });
    expect(by('warranty_id')).toMatchObject({ is_nullable: 'NO' });
    expect(by('threshold_days')).toMatchObject({ is_nullable: 'NO' });
    expect(by('status')).toMatchObject({ is_nullable: 'NO' });
    expect(by('sent_at')).toMatchObject({ data_type: 'timestamp with time zone', is_nullable: 'YES' });
    expect(by('retry_count')).toMatchObject({ data_type: 'integer', is_nullable: 'NO' });
    expect(by('next_retry_at')).toMatchObject({ data_type: 'timestamp with time zone', is_nullable: 'YES' });
    expect(by('last_error')).toMatchObject({ is_nullable: 'YES' });
  });

  it('RLS is enabled on both tables', async () => {
    const r = rows<{ relname: string; relrowsecurity: boolean }>(
      await db.query(
        `SELECT relname::text AS relname, relrowsecurity FROM pg_class
         WHERE relnamespace = 'public'::regnamespace AND relname IN ('devices', 'notification_logs')`,
      ),
    );
    expect(r).toHaveLength(2);
    for (const t of r) expect(t.relrowsecurity).toBe(true);
  });

  it('devices enforces push_token uniqueness, length and platform values', async () => {
    const ins = (token: string, platform: string) =>
      db.query(`INSERT INTO public.devices (user_id, push_token, platform) VALUES ($1, $2, $3)`, [
        userA,
        token,
        platform,
      ]);
    await ins('ExponentPushToken[schema-1]', 'ios');
    expect(await rejects(() => ins('ExponentPushToken[schema-1]', 'android'))).toBe(true);
    expect(await rejects(() => ins('ExponentPushToken[schema-2]', 'web'))).toBe(true);
    expect(await rejects(() => ins('x'.repeat(501), 'ios'))).toBe(true);
    await ins('y'.repeat(500), 'android');
  });

  it('notification_logs defaults to pending with retry_count 0', async () => {
    await insertLog(warrantyA, 30);
    const r = rows<{ status: string; retry_count: number; sent_at: string | null; next_retry_at: string | null }>(
      await db.query(
        `SELECT status, retry_count, sent_at, next_retry_at FROM public.notification_logs
         WHERE warranty_id = $1 AND threshold_days = 30`,
        [warrantyA],
      ),
    );
    expect(r[0]).toMatchObject({ status: 'pending', retry_count: 0, sent_at: null, next_retry_at: null });
  });

  it('notification_logs rejects a duplicate (warranty_id, threshold_days)', async () => {
    await insertLog(warrantyA, 7);
    expect(await rejects(() => insertLog(warrantyA, 7))).toBe(true);
    expect(
      rows<{ n: number }>(
        await db.query(
          `SELECT count(*)::int AS n FROM public.notification_logs WHERE warranty_id = $1 AND threshold_days = 7`,
          [warrantyA],
        ),
      )[0].n,
    ).toBe(1);
  });

  it('notification_logs accepts only thresholds 30, 7, 1 and known statuses', async () => {
    expect(await rejects(() => insertLog(warrantyA, 14))).toBe(true);
    expect(await rejects(() => insertLog(warrantyA, 0))).toBe(true);
    expect(await rejects(() => insertLog(warrantyB, 30, 'queued'))).toBe(true);
    await insertLog(warrantyB, 1, 'sent');
    await insertLog(warrantyB, 30, 'failed');
  });

  it('notification_logs references an existing warranty', async () => {
    expect(await rejects(() => insertLog(999_999_999, 30))).toBe(true);
  });

  it('a user sees only notification logs of own products', async () => {
    const seenA = rows<{ warranty_id: number }>(
      await db.asUser(userA).query(`SELECT warranty_id::int AS warranty_id FROM public.notification_logs`),
    );
    expect(seenA.length).toBeGreaterThan(0);
    expect(seenA.every((l) => l.warranty_id === warrantyA)).toBe(true);
    const seenB = rows<{ warranty_id: number }>(
      await db.asUser(userB).query(`SELECT warranty_id::int AS warranty_id FROM public.notification_logs`),
    );
    expect(seenB.length).toBeGreaterThan(0);
    expect(seenB.every((l) => l.warranty_id === warrantyB)).toBe(true);
  });

  it('anon sees no notification logs and no devices', async () => {
    const anonDb = db.asAnon();
    const logs = await anonDb
      .query(`SELECT count(*)::int AS n FROM public.notification_logs`)
      .then((r) => rows<{ n: number }>(r)[0].n)
      .catch(() => 0);
    expect(logs).toBe(0);
    const devices = await anonDb
      .query(`SELECT count(*)::int AS n FROM public.devices`)
      .then((r) => rows<{ n: number }>(r)[0].n)
      .catch(() => 0);
    expect(devices).toBe(0);
  });

  it('clients cannot insert, update or delete notification logs', async () => {
    const before = await logCount(warrantyA);
    await swallow(() =>
      db
        .asUser(userA)
        .query(`INSERT INTO public.notification_logs (warranty_id, threshold_days) VALUES ($1, 1)`, [warrantyA]),
    );
    expect(await logCount(warrantyA)).toBe(before);

    await swallow(() =>
      db
        .asUser(userA)
        .query(`UPDATE public.notification_logs SET status = 'sent', retry_count = 3 WHERE warranty_id = $1`, [
          warrantyA,
        ]),
    );
    const after = rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.notification_logs
         WHERE warranty_id = $1 AND (status = 'sent' OR retry_count = 3)`,
        [warrantyA],
      ),
    )[0].n;
    expect(after).toBe(0);

    await swallow(() =>
      db.asUser(userA).query(`DELETE FROM public.notification_logs WHERE warranty_id = $1`, [warrantyA]),
    );
    expect(await logCount(warrantyA)).toBe(before);
  });

  it('a user sees only own devices and cannot delete another user\'s device', async () => {
    await db.query(`INSERT INTO public.devices (user_id, push_token, platform) VALUES ($1, $2, 'android')`, [
      userB,
      'ExponentPushToken[rls-b]',
    ]);
    const seenA = rows<{ user_id: string }>(
      await db.asUser(userA).query(`SELECT user_id::text AS user_id FROM public.devices`),
    );
    expect(seenA.length).toBeGreaterThan(0);
    expect(seenA.every((d) => d.user_id === userA)).toBe(true);
    const seenB = rows<{ push_token: string; user_id: string }>(
      await db.asUser(userB).query(`SELECT push_token, user_id::text AS user_id FROM public.devices`),
    );
    expect(seenB).toEqual([expect.objectContaining({ push_token: 'ExponentPushToken[rls-b]', user_id: userB })]);

    await swallow(() =>
      db.asUser(userA).query(`DELETE FROM public.devices WHERE push_token = 'ExponentPushToken[rls-b]'`),
    );
    await swallow(() =>
      db.asUser(userA).query(`UPDATE public.devices SET user_id = $1 WHERE push_token = 'ExponentPushToken[rls-b]'`, [
        userA,
      ]),
    );
    const still = rows<{ user_id: string }>(
      await db.query(`SELECT user_id::text AS user_id FROM public.devices WHERE push_token = 'ExponentPushToken[rls-b]'`),
    );
    expect(still).toEqual([{ user_id: userB }]);
  });

  it('deleting a product cascades to its notification logs', async () => {
    expect(await logCount(warrantyB)).toBeGreaterThan(0);
    const res = await db.asUser(userB).rpc('delete_product', { p_product_id: productB });
    expect(res).toMatchObject({ ok: true });
    expect(await logCount(warrantyB)).toBe(0);
  });
});
