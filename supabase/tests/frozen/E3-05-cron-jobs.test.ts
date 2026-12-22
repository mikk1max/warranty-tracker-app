import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Req = { id: number; url: string; headers: Record<string, string> };

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T09:00:00Z';
const SEND_URL = 'http://functions.test/functions/v1/send-reminders';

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

describe('E3-05 pg_cron reminder jobs', () => {
  let db: Db;
  let userA: string;

  beforeEach(async () => {
    db = await createTestDb({ until: '20260701000004' });
    userA = await db.createUser('e3-05-cron@example.com');
  }, 60_000);

  afterEach(async () => {
    await db?.close();
  });

  const job = async (name: string) =>
    rows<{ jobname: string; schedule: string; command: string }>(
      await db.query(
        `SELECT jobname::text AS jobname, schedule::text AS schedule, command::text AS command
         FROM cron.job WHERE jobname = $1`,
        [name],
      ),
    );

  const requests = async () =>
    rows<Req>(
      await db.query(`SELECT id::int AS id, url::text AS url, headers::jsonb AS headers FROM net.http_requests ORDER BY id`),
    );

  const runJob = async (name: string) => {
    const j = await job(name);
    expect(j).toHaveLength(1);
    await db.query(j[0].command);
  };

  const newRequests = async (fn: () => Promise<unknown>) => {
    const before = new Set((await requests()).map((r) => r.id));
    await fn();
    return (await requests()).filter((r) => !before.has(r.id));
  };

  // pending log of a statutory warranty 30 days before expiry
  const pendingLog = async () => {
    const res = await db.asUser(userA).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', receipt_path: `${userA}/r.jpg`, purchase_date: purchaseFor(30) },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true });
    await db.asService().query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz)`, [NOW]);
    const found = rows<{ id: number }>(
      await db.query(
        `SELECT l.notification_id::int AS id
         FROM public.notification_logs l
         JOIN public.warranty_records w ON w.warranty_id = l.warranty_id
         WHERE w.product_id = $1`,
        [res.product_id],
      ),
    );
    expect(found).toHaveLength(1);
    return found[0].id;
  };

  const setRetry = (logId: number, expr: string, status = 'pending') =>
    db.query(
      `UPDATE public.notification_logs
       SET retry_count = 1, next_retry_at = ${expr}, status = $2
       WHERE notification_id = $1`,
      [logId, status],
    );

  const hasDue = async (now: string) =>
    rows<{ r: boolean }>(
      await db.asService().query(`SELECT public.has_due_reminder_retries($1::timestamptz) AS r`, [now]),
    )[0].r;

  describe('cron.job', () => {
    it('contains send-reminders-daily at 09:00 UTC', async () => {
      const j = await job('send-reminders-daily');
      expect(j).toHaveLength(1);
      expect(j[0].schedule).toBe('0 9 * * *');
      expect(j[0].command).toContain('invoke_edge_function');
    });

    it('contains send-reminders-retry every minute', async () => {
      const j = await job('send-reminders-retry');
      expect(j).toHaveLength(1);
      expect(j[0].schedule).toBe('* * * * *');
      expect(j[0].command).toContain('invoke_edge_function');
    });
  });

  describe('job commands', () => {
    it('the daily job posts to send-reminders with the cron secret', async () => {
      const added = await newRequests(() => runJob('send-reminders-daily'));
      expect(added).toHaveLength(1);
      expect(added[0].url).toBe(SEND_URL);
      expect(added[0].headers).toMatchObject({ 'x-cron-secret': 'test-cron-secret' });
    });

    it('the retry job without any notification logs adds no request', async () => {
      expect(await newRequests(() => runJob('send-reminders-retry'))).toHaveLength(0);
    });

    it('the retry job with only a future retry adds no request', async () => {
      const logId = await pendingLog();
      await setRetry(logId, `now() + interval '10 minutes'`);
      expect(await newRequests(() => runJob('send-reminders-retry'))).toHaveLength(0);
    });

    it('the retry job with a due retry posts to send-reminders with the cron secret', async () => {
      const logId = await pendingLog();
      await setRetry(logId, `now() - interval '1 minute'`);
      const added = await newRequests(() => runJob('send-reminders-retry'));
      expect(added).toHaveLength(1);
      expect(added[0].url).toBe(SEND_URL);
      expect(added[0].headers).toMatchObject({ 'x-cron-secret': 'test-cron-secret' });
    });

    it('the retry job ignores a past next_retry_at on a log that is no longer pending', async () => {
      const logId = await pendingLog();
      await setRetry(logId, `now() - interval '1 minute'`, 'sent');
      expect(await newRequests(() => runJob('send-reminders-retry'))).toHaveLength(0);
    });
  });

  describe('has_due_reminder_retries', () => {
    it('is false without logs', async () => {
      expect(await hasDue(NOW)).toBe(false);
    });

    it('is false for a fresh pending log without next_retry_at', async () => {
      await pendingLog();
      expect(await hasDue(NOW)).toBe(false);
    });

    it('compares next_retry_at with p_now inclusively', async () => {
      const logId = await pendingLog();
      await setRetry(logId, `'2026-06-15T09:05:00Z'::timestamptz`);
      expect(await hasDue('2026-06-15T09:04:59Z')).toBe(false);
      expect(await hasDue('2026-06-15T09:05:00Z')).toBe(true);
      expect(await hasDue('2026-06-15T09:06:00Z')).toBe(true);
    });

    it('is false for failed logs', async () => {
      const logId = await pendingLog();
      await setRetry(logId, `'2026-06-15T09:05:00Z'::timestamptz`, 'failed');
      expect(await hasDue('2026-06-15T09:10:00Z')).toBe(false);
    });
  });

  describe('privileges', () => {
    it('authenticated and anon cannot call invoke_edge_function', async () => {
      const added = await newRequests(async () => {
        expect(
          await rejects(() => db.asUser(userA).query(`SELECT public.invoke_edge_function('send-reminders')`)),
        ).toBe(true);
        expect(await rejects(() => db.asUser(userA).rpc('invoke_edge_function', { p_name: 'send-reminders' }))).toBe(
          true,
        );
        expect(await rejects(() => db.asAnon().query(`SELECT public.invoke_edge_function('send-reminders')`))).toBe(
          true,
        );
      });
      expect(added).toHaveLength(0);
    });

    it('service role can call invoke_edge_function for a given function name', async () => {
      const added = await newRequests(() =>
        db.asService().query(`SELECT public.invoke_edge_function('send-reminders')`),
      );
      expect(added).toHaveLength(1);
      expect(added[0].url).toBe(SEND_URL);
      expect(added[0].headers).toMatchObject({ 'x-cron-secret': 'test-cron-secret' });
    });

    it('authenticated and anon cannot call has_due_reminder_retries', async () => {
      expect(
        await rejects(() =>
          db.asUser(userA).query(`SELECT public.has_due_reminder_retries($1::timestamptz)`, [NOW]),
        ),
      ).toBe(true);
      expect(
        await rejects(() => db.asAnon().query(`SELECT public.has_due_reminder_retries($1::timestamptz)`, [NOW])),
      ).toBe(true);
    });
  });
});
