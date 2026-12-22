import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type LogRow = {
  notification_id: number;
  status: string;
  retry_count: number;
  next_retry_at: string | null;
  sent_at: string | null;
  last_error: string | null;
};

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T09:00:00Z';
const plus = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString();
const ms = (v: string | null) => (v == null ? null : Date.parse(v));

// purchase date whose statutory (24 months) warranty has `days` remaining on 2026-06-15
const purchaseFor = (days: number) => {
  const d = new Date(Date.UTC(2026, 5, 15 + days));
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${d.getUTCFullYear() - 2}-${mm}-${dd}`;
};

const rejects = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

describe('E3-03 record_push_result and delete_invalid_token', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeEach(async () => {
    db = await createTestDb({ until: '20260701000004' });
    userA = await db.createUser('e3-03a@example.com');
    userB = await db.createUser('e3-03b@example.com');
  }, 60_000);

  afterEach(async () => {
    await db?.close();
  });

  const register = async (uid: string, days: number) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', receipt_path: `${uid}/r.jpg`, purchase_date: purchaseFor(days) },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const device = async (uid: string, token: string) => {
    const res = await db.asUser(uid).rpc('register_device', { p_push_token: token, p_platform: 'ios' });
    expect(res).toMatchObject({ ok: true });
  };

  // creates a product with a statutory warranty 30 days from expiry and returns its pending log id
  const pendingLog = async (uid = userA) => {
    const productId = await register(uid, 30);
    await db.asService().query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz)`, [NOW]);
    const found = rows<{ id: number }>(
      await db.query(
        `SELECT l.notification_id::int AS id
         FROM public.notification_logs l
         JOIN public.warranty_records w ON w.warranty_id = l.warranty_id
         WHERE w.product_id = $1 AND w.type = 'statutory'`,
        [productId],
      ),
    );
    expect(found).toHaveLength(1);
    return { productId, logId: found[0].id };
  };

  const log = async (logId: number): Promise<LogRow | undefined> =>
    rows<LogRow>(
      await db.query(
        `SELECT notification_id::int AS notification_id, status::text AS status, retry_count,
                to_char(next_retry_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS next_retry_at,
                to_char(sent_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS sent_at,
                last_error
         FROM public.notification_logs WHERE notification_id = $1`,
        [logId],
      ),
    )[0];

  const pushFailedLogs = async () =>
    rows<{ flow: string; error_code: string }>(
      await db.query(`SELECT flow, error_code FROM public.error_logs WHERE error_code = 'PUSH_FAILED'`),
    );

  const allErrorLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  const record = (logId: number, ok: boolean, error: string | null, now: string) =>
    db.asService().rpc('record_push_result', { p_log_id: logId, p_ok: ok, p_error: error, p_now: now });

  describe('record_push_result', () => {
    it('success marks the log sent with sent_at = p_now', async () => {
      const { logId } = await pendingLog();
      const t = plus(NOW, 2);
      await record(logId, true, null, t);
      const row = await log(logId);
      expect(row).toMatchObject({ status: 'sent' });
      expect(ms(row!.sent_at)).toBe(Date.parse(t));
      expect(await pushFailedLogs()).toHaveLength(0);
    });

    it('failures at retry_count 0, 1, 2 schedule retries after 1, 5 and 15 minutes and stay pending', async () => {
      const { logId } = await pendingLog();
      const errorsBefore = await allErrorLogs();

      const t1 = NOW;
      await record(logId, false, 'expo error', t1);
      let row = await log(logId);
      expect(row).toMatchObject({ status: 'pending', retry_count: 1 });
      expect(ms(row!.next_retry_at)).toBe(Date.parse(plus(t1, 1)));
      expect(row!.sent_at).toBeNull();

      const t2 = plus(t1, 1);
      await record(logId, false, 'expo error', t2);
      row = await log(logId);
      expect(row).toMatchObject({ status: 'pending', retry_count: 2 });
      expect(ms(row!.next_retry_at)).toBe(Date.parse(plus(t2, 5)));

      const t3 = plus(t2, 5);
      await record(logId, false, 'expo error', t3);
      row = await log(logId);
      expect(row).toMatchObject({ status: 'pending', retry_count: 3 });
      expect(ms(row!.next_retry_at)).toBe(Date.parse(plus(t3, 15)));

      expect(await pushFailedLogs()).toHaveLength(0);
      expect(await allErrorLogs()).toBe(errorsBefore);
    });

    it('the fourth failure (retry_count 3) makes the log failed with last_error and logs PUSH_FAILED in FLOW_4', async () => {
      const { logId } = await pendingLog();
      let t = NOW;
      for (const wait of [1, 5, 15]) {
        await record(logId, false, 'expo error', t);
        t = plus(t, wait);
      }
      await record(logId, false, 'final expo error', t);
      const row = await log(logId);
      expect(row).toMatchObject({ status: 'failed', retry_count: 3, last_error: 'final expo error' });
      expect(row!.sent_at).toBeNull();
      const failed = await pushFailedLogs();
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ flow: 'FLOW_4', error_code: 'PUSH_FAILED' });
    });

    it('failure on a log aged to retry_count 3 is final', async () => {
      const { logId } = await pendingLog();
      await db.query(
        `UPDATE public.notification_logs SET retry_count = 3, next_retry_at = $2::timestamptz WHERE notification_id = $1`,
        [logId, NOW],
      );
      await record(logId, false, 'boom', plus(NOW, 1));
      expect(await log(logId)).toMatchObject({ status: 'failed', last_error: 'boom' });
      expect(await pushFailedLogs()).toEqual([expect.objectContaining({ flow: 'FLOW_4', error_code: 'PUSH_FAILED' })]);
    });

    it('success after earlier failures marks the log sent', async () => {
      const { logId } = await pendingLog();
      await record(logId, false, 'expo error', NOW);
      await record(logId, false, 'expo error', plus(NOW, 1));
      const t = plus(NOW, 6);
      await record(logId, true, null, t);
      const row = await log(logId);
      expect(row).toMatchObject({ status: 'sent' });
      expect(ms(row!.sent_at)).toBe(Date.parse(t));
      expect(await pushFailedLogs()).toHaveLength(0);
    });

    it('NO_DEVICE fails the log at once without retries and without PUSH_FAILED', async () => {
      const { logId } = await pendingLog();
      await record(logId, false, 'NO_DEVICE', NOW);
      const row = await log(logId);
      expect(row).toMatchObject({ status: 'failed', retry_count: 0, last_error: 'NO_DEVICE' });
      expect(row!.next_retry_at).toBeNull();
      expect(row!.sent_at).toBeNull();
      expect(await pushFailedLogs()).toHaveLength(0);
    });

    it('NO_DEVICE after a failed attempt also fails at once without PUSH_FAILED', async () => {
      const { logId } = await pendingLog();
      await record(logId, false, 'expo error', NOW);
      await record(logId, false, 'NO_DEVICE', plus(NOW, 1));
      const row = await log(logId);
      expect(row).toMatchObject({ status: 'failed', retry_count: 1, last_error: 'NO_DEVICE' });
      expect(await pushFailedLogs()).toHaveLength(0);
    });

    it('a NO_DEVICE log is not claimed again later', async () => {
      const { logId } = await pendingLog();
      await record(logId, false, 'NO_DEVICE', NOW);
      const res = await db
        .asService()
        .query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz) AS r`, [plus(NOW, 30)]);
      expect(JSON.stringify(rows<{ r: unknown }>(res))).not.toContain(`"log_id":${logId}`);
      expect(await log(logId)).toMatchObject({ status: 'failed' });
    });

    it('a log removed by deleting the product is ignored without error or changes', async () => {
      const { productId, logId } = await pendingLog();
      const other = await pendingLog(userB);
      const del = await db.asUser(userA).rpc('delete_product', { p_product_id: productId });
      expect(del).toMatchObject({ ok: true });
      expect(await log(logId)).toBeUndefined();
      const errorsBefore = await allErrorLogs();

      expect(await rejects(() => record(logId, false, 'expo error', NOW))).toBe(false);
      expect(await rejects(() => record(logId, true, null, NOW))).toBe(false);
      expect(await rejects(() => record(logId, false, 'NO_DEVICE', NOW))).toBe(false);

      expect(await log(logId)).toBeUndefined();
      expect(await allErrorLogs()).toBe(errorsBefore);
      expect(await log(other.logId)).toMatchObject({ status: 'pending', retry_count: 0 });
    });

    it('a log id that never existed is ignored without error', async () => {
      const errorsBefore = await allErrorLogs();
      expect(await rejects(() => record(987654321, false, 'expo error', NOW))).toBe(false);
      expect(await rejects(() => record(987654321, true, null, NOW))).toBe(false);
      expect(await allErrorLogs()).toBe(errorsBefore);
    });

    it('authenticated users and anon cannot call it', async () => {
      const { logId } = await pendingLog();
      expect(
        await rejects(() =>
          db.asUser(userA).rpc('record_push_result', { p_log_id: logId, p_ok: true, p_error: null, p_now: NOW }),
        ),
      ).toBe(true);
      expect(
        await rejects(() =>
          db.asAnon().rpc('record_push_result', { p_log_id: logId, p_ok: true, p_error: null, p_now: NOW }),
        ),
      ).toBe(true);
      expect(await log(logId)).toMatchObject({ status: 'pending', retry_count: 0 });
    });
  });

  describe('delete_invalid_token', () => {
    const tokens = async () =>
      rows<{ push_token: string }>(await db.query(`SELECT push_token FROM public.devices ORDER BY push_token`)).map(
        (r) => r.push_token,
      );

    it('deletes only the device with the given token', async () => {
      await device(userA, 'ExponentPushToken[a1]');
      await device(userA, 'ExponentPushToken[a2]');
      await device(userB, 'ExponentPushToken[b1]');
      await db.asService().rpc('delete_invalid_token', { p_push_token: 'ExponentPushToken[a1]' });
      const left = await tokens();
      expect(left).not.toContain('ExponentPushToken[a1]');
      expect(left).toEqual(expect.arrayContaining(['ExponentPushToken[a2]', 'ExponentPushToken[b1]']));
    });

    it('an unknown token is a no-op without error', async () => {
      await device(userA, 'ExponentPushToken[a1]');
      expect(
        await rejects(() => db.asService().rpc('delete_invalid_token', { p_push_token: 'ExponentPushToken[none]' })),
      ).toBe(false);
      expect(await tokens()).toContain('ExponentPushToken[a1]');
    });

    it('a deleted token is no longer returned by claim_due_reminders', async () => {
      await device(userA, 'ExponentPushToken[a1]');
      await device(userA, 'ExponentPushToken[a2]');
      await db.asService().rpc('delete_invalid_token', { p_push_token: 'ExponentPushToken[a1]' });
      await register(userA, 30);
      const res = await db.asService().query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz) AS r`, [NOW]);
      const text = JSON.stringify(rows<{ r: unknown }>(res));
      expect(text).toContain('ExponentPushToken[a2]');
      expect(text).not.toContain('ExponentPushToken[a1]');
    });

    it('authenticated users and anon cannot call it', async () => {
      await device(userA, 'ExponentPushToken[a1]');
      await device(userB, 'ExponentPushToken[b1]');
      expect(
        await rejects(() => db.asUser(userA).rpc('delete_invalid_token', { p_push_token: 'ExponentPushToken[b1]' })),
      ).toBe(true);
      expect(
        await rejects(() => db.asAnon().rpc('delete_invalid_token', { p_push_token: 'ExponentPushToken[a1]' })),
      ).toBe(true);
      expect(await tokens()).toEqual(expect.arrayContaining(['ExponentPushToken[a1]', 'ExponentPushToken[b1]']));
    });
  });
});
