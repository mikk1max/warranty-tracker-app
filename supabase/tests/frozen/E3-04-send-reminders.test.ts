import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFunctionDeps, createTestDb } from '../support';
import type { FunctionDeps } from '../support';
import type { PushMessage } from '../../functions/_shared/ports.ts';
import { handle } from '../../functions/send-reminders/handler.ts';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type LogRow = {
  notification_id: number;
  threshold_days: number;
  status: string;
  retry_count: number;
  last_error: string | null;
  has_sent_at: boolean;
  next_ms: number | null;
};

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T09:00:00Z';
const MIN_MS = 60_000;
const TITLE = 'Warranty expiring';
const URL_ = 'http://functions.test/functions/v1/send-reminders';

const ymd = (d: Date) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;

// purchase date whose statutory (24 months) warranty has `days` remaining on 2026-06-15
const purchaseFor = (days: number) => {
  const d = new Date(Date.UTC(2026, 5, 15 + days));
  return `${d.getUTCFullYear() - 2}-${ymd(d).slice(5)}`;
};

const cronRequest = (secret?: string) =>
  new Request(URL_, {
    method: 'POST',
    headers: secret === undefined ? { 'content-type': 'application/json' } : { 'content-type': 'application/json', 'x-cron-secret': secret },
    body: '{}',
  });

describe('E3-04 send-reminders Edge Function', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let deps: FunctionDeps;
  let attempted: PushMessage[];

  beforeEach(async () => {
    db = await createTestDb({ until: '20260701000004' });
    userA = await db.createUser('e3-04a@example.com');
    userB = await db.createUser('e3-04b@example.com');
    deps = createFunctionDeps(db);
    deps.clock.set(NOW);
    attempted = [];
    const original = deps.push.send.bind(deps.push);
    deps.push.send = async (messages: PushMessage[]) => {
      attempted.push(...messages);
      return original(messages);
    };
  }, 60_000);

  afterEach(async () => {
    await db?.close();
  });

  const register = async (uid: string, p: Record<string, unknown>) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', receipt_path: `${uid}/r.jpg`, ...p },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const statutoryIn = (uid: string, days: number, extra: Record<string, unknown> = {}) =>
    register(uid, { purchase_date: purchaseFor(days), ...extra });

  const device = async (uid: string, token: string) => {
    const res = await db.asUser(uid).rpc('register_device', { p_push_token: token, p_platform: 'ios' });
    expect(res).toMatchObject({ ok: true });
  };

  const run = async (secret: string | undefined = 'test-cron-secret') => {
    const res = await handle(cronRequest(secret), deps);
    return res;
  };

  const runOk = async () => {
    const res = await run();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  };

  const logsOf = async (productId: number, type = 'statutory') =>
    rows<LogRow>(
      await db.query(
        `SELECT l.notification_id::int AS notification_id, l.threshold_days, l.status::text AS status,
                l.retry_count, l.last_error, (l.sent_at IS NOT NULL) AS has_sent_at,
                (extract(epoch FROM l.next_retry_at) * 1000)::float8 AS next_ms
         FROM public.notification_logs l
         JOIN public.warranty_records w ON w.warranty_id = l.warranty_id
         WHERE w.product_id = $1 AND w.type = $2
         ORDER BY l.threshold_days DESC`,
        [productId, type],
      ),
    );

  const totalLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.notification_logs`))[0].n;

  const tokensOf = async (uid: string) =>
    rows<{ push_token: string }>(
      await db.query(`SELECT push_token FROM public.devices WHERE user_id = $1 ORDER BY push_token`, [uid]),
    ).map((r) => r.push_token);

  const pushFailed = async () =>
    rows<{ flow: string; error_code: string }>(
      await db.query(`SELECT flow, error_code FROM public.error_logs WHERE error_code = 'PUSH_FAILED'`),
    );

  const forProduct = (pid: number) => attempted.filter((m) => m.data?.product_id === pid);

  describe('cron secret', () => {
    it('returns 401 without x-cron-secret and does nothing', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      await statutoryIn(userA, 30);
      const res = await handle(cronRequest(undefined), deps);
      expect(res.status).toBe(401);
      expect(attempted).toHaveLength(0);
      expect(await totalLogs()).toBe(0);
    });

    it('returns 401 with a wrong x-cron-secret and does nothing', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      await statutoryIn(userA, 30);
      const res = await run('wrong-secret');
      expect(res.status).toBe(401);
      expect(attempted).toHaveLength(0);
      expect(await totalLogs()).toBe(0);
    });

    it('returns 200 {ok:true} with the correct secret even when nothing is due', async () => {
      await runOk();
      expect(attempted).toHaveLength(0);
    });
  });

  describe('sending', () => {
    it('sends the exact message to every owner token and marks the log sent', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      await device(userA, 'ExponentPushToken[a-2]');
      const pid = await statutoryIn(userA, 30, { brand: 'Samsung', model: 'Galaxy S25' });

      await runOk();

      const msgs = forProduct(pid);
      expect(msgs).toHaveLength(2);
      expect(msgs.map((m) => m.token)).toEqual(
        expect.arrayContaining(['ExponentPushToken[a-1]', 'ExponentPushToken[a-2]']),
      );
      for (const m of msgs) {
        expect(m).toMatchObject({
          title: TITLE,
          body: 'Samsung Galaxy S25: statutory warranty expires in 30 days',
          data: { product_id: pid },
        });
      }
      expect(deps.push.sent).toHaveLength(2);

      const logs = await logsOf(pid);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ threshold_days: 30, status: 'sent', has_sent_at: true });
    });

    it('uses the commercial warranty type in the body', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      // commercial 12 months from 2025-06-22 expires 2026-06-22 (7 days); statutory far away
      const pid = await register(userA, {
        brand: 'LG',
        model: 'OLED C4',
        purchase_date: '2025-06-22',
        commercial_period_months: 12,
      });

      await runOk();

      const msgs = forProduct(pid);
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatchObject({
        token: 'ExponentPushToken[a-1]',
        title: TITLE,
        body: 'LG OLED C4: commercial warranty expires in 7 days',
        data: { product_id: pid },
      });
      expect(await logsOf(pid, 'commercial')).toEqual([
        expect.objectContaining({ threshold_days: 7, status: 'sent' }),
      ]);
    });

    it('sends once per threshold across the threshold days (30, 7, 1) and not on days in between', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      const pid = await statutoryIn(userA, 30, { brand: 'Dyson', model: 'V15' });

      await runOk();
      expect(forProduct(pid).map((m) => m.body)).toEqual(['Dyson V15: statutory warranty expires in 30 days']);

      await runOk();
      expect(forProduct(pid)).toHaveLength(1);

      deps.clock.advanceDays(1);
      await runOk();
      expect(forProduct(pid)).toHaveLength(1);

      deps.clock.advanceDays(22); // 7 days remaining
      await runOk();
      expect(forProduct(pid).map((m) => m.body)).toEqual([
        'Dyson V15: statutory warranty expires in 30 days',
        'Dyson V15: statutory warranty expires in 7 days',
      ]);

      deps.clock.advanceDays(6); // 1 day remaining
      await runOk();
      expect(forProduct(pid)[2]).toMatchObject({
        title: TITLE,
        body: 'Dyson V15: statutory warranty expires in 1 days',
        data: { product_id: pid },
      });

      deps.clock.advanceDays(1); // 0 days remaining: threshold 1 already logged
      await runOk();
      expect(forProduct(pid)).toHaveLength(3);

      const logs = await logsOf(pid);
      expect(logs.map((l) => [l.threshold_days, l.status])).toEqual([
        [30, 'sent'],
        [7, 'sent'],
        [1, 'sent'],
      ]);
    });

    it('uses days_remaining at the attempt time, including 0 days', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      const pid = await statutoryIn(userA, 0, { brand: 'Apple', model: 'iPhone 16' });
      await runOk();
      expect(forProduct(pid)).toEqual([
        expect.objectContaining({ body: 'Apple iPhone 16: statutory warranty expires in 0 days' }),
      ]);
    });

    it('sends each owner only their own reminders', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      await device(userB, 'ExponentPushToken[b-1]');
      const pa = await statutoryIn(userA, 30, { brand: 'Sony', model: 'WH-1000XM5' });
      const pb = await statutoryIn(userB, 7, { brand: 'Canon', model: 'R6' });

      await runOk();

      expect(forProduct(pa).map((m) => m.token)).toEqual(['ExponentPushToken[a-1]']);
      expect(forProduct(pb).map((m) => m.token)).toEqual(['ExponentPushToken[b-1]']);
      expect(forProduct(pb)[0].body).toBe('Canon R6: statutory warranty expires in 7 days');
    });
  });

  describe('devices', () => {
    it('owner without devices: log failed NO_DEVICE, nothing sent, no retries', async () => {
      await device(userB, 'ExponentPushToken[b-1]');
      const pid = await statutoryIn(userA, 30);

      await runOk();
      expect(attempted).toHaveLength(0);
      expect(await logsOf(pid)).toEqual([
        expect.objectContaining({ status: 'failed', last_error: 'NO_DEVICE', retry_count: 0 }),
      ]);

      for (const m of [1, 5, 15]) {
        deps.clock.advanceMinutes(m);
        await runOk();
      }
      expect(attempted).toHaveLength(0);
      expect(await logsOf(pid)).toEqual([
        expect.objectContaining({ status: 'failed', last_error: 'NO_DEVICE', retry_count: 0 }),
      ]);
      expect(await pushFailed()).toHaveLength(0);
    });

    it('an invalid token is deleted and one ok result is enough for success', async () => {
      await device(userA, 'ExponentPushToken[bad]');
      await device(userA, 'ExponentPushToken[good]');
      deps.push.invalidTokens.add('ExponentPushToken[bad]');
      const pid = await statutoryIn(userA, 30);

      await runOk();

      expect(forProduct(pid).map((m) => m.token)).toEqual(
        expect.arrayContaining(['ExponentPushToken[bad]', 'ExponentPushToken[good]']),
      );
      expect(await tokensOf(userA)).toEqual(['ExponentPushToken[good]']);
      expect(await logsOf(pid)).toEqual([expect.objectContaining({ status: 'sent', has_sent_at: true })]);
    });

    it('all tokens invalid: tokens deleted and log failed NO_DEVICE without retries', async () => {
      await device(userA, 'ExponentPushToken[bad-1]');
      await device(userA, 'ExponentPushToken[bad-2]');
      deps.push.invalidTokens.add('ExponentPushToken[bad-1]');
      deps.push.invalidTokens.add('ExponentPushToken[bad-2]');
      const pid = await statutoryIn(userA, 30);

      await runOk();

      expect(await tokensOf(userA)).toEqual([]);
      expect(await logsOf(pid)).toEqual([
        expect.objectContaining({ status: 'failed', last_error: 'NO_DEVICE', retry_count: 0 }),
      ]);

      const before = attempted.length;
      deps.clock.advanceMinutes(1);
      await runOk();
      expect(attempted).toHaveLength(before);
      expect(await pushFailed()).toHaveLength(0);
    });

    it('an invalid token plus an error result is a failure that schedules a retry', async () => {
      await device(userA, 'ExponentPushToken[bad]');
      await device(userA, 'ExponentPushToken[err]');
      deps.push.invalidTokens.add('ExponentPushToken[bad]');
      deps.push.failTokens.add('ExponentPushToken[err]');
      const pid = await statutoryIn(userA, 30);

      await runOk();

      expect(await tokensOf(userA)).toEqual(['ExponentPushToken[err]']);
      expect(await logsOf(pid)).toEqual([
        expect.objectContaining({ status: 'pending', retry_count: 1, next_ms: Date.parse(NOW) + MIN_MS }),
      ]);
    });

    it('does not delete a token that only returned an error', async () => {
      await device(userA, 'ExponentPushToken[err]');
      deps.push.failTokens.add('ExponentPushToken[err]');
      await statutoryIn(userA, 30);
      await runOk();
      expect(await tokensOf(userA)).toEqual(['ExponentPushToken[err]']);
    });
  });

  describe('retries', () => {
    it('retries after 1, 5 and 15 minutes; the third failed retry makes the log failed with PUSH_FAILED', async () => {
      await device(userA, 'ExponentPushToken[err]');
      deps.push.failTokens.add('ExponentPushToken[err]');
      const pid = await statutoryIn(userA, 30);
      const t0 = Date.parse(NOW);

      await runOk();
      expect(forProduct(pid)).toHaveLength(1);
      expect(await logsOf(pid)).toEqual([
        expect.objectContaining({ status: 'pending', retry_count: 1, next_ms: t0 + 1 * MIN_MS }),
      ]);

      deps.clock.advanceMinutes(1);
      await runOk();
      expect(forProduct(pid)).toHaveLength(2);
      expect(await logsOf(pid)).toEqual([
        expect.objectContaining({ status: 'pending', retry_count: 2, next_ms: t0 + 6 * MIN_MS }),
      ]);

      // not yet due (due at +6)
      deps.clock.advanceMinutes(4);
      await runOk();
      expect(forProduct(pid)).toHaveLength(2);

      deps.clock.advanceMinutes(1);
      await runOk();
      expect(forProduct(pid)).toHaveLength(3);
      expect(await logsOf(pid)).toEqual([
        expect.objectContaining({ status: 'pending', retry_count: 3, next_ms: t0 + 21 * MIN_MS }),
      ]);
      expect(await pushFailed()).toHaveLength(0);

      deps.clock.advanceMinutes(15);
      await runOk();
      expect(forProduct(pid)).toHaveLength(4);
      const logs = await logsOf(pid);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ status: 'failed', retry_count: 3, has_sent_at: false });
      expect(logs[0].last_error).toEqual(expect.stringContaining('push failed'));
      expect(await pushFailed()).toEqual([expect.objectContaining({ flow: 'FLOW_4', error_code: 'PUSH_FAILED' })]);

      for (const m of [1, 5, 15]) {
        deps.clock.advanceMinutes(m);
        await runOk();
      }
      expect(forProduct(pid)).toHaveLength(4);
    });

    it('a successful retry marks the log sent', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      const pid = await statutoryIn(userA, 7, { brand: 'Bosch', model: 'Serie 6' });
      deps.push.failTimes(1);

      await runOk();
      expect(deps.push.sent).toHaveLength(0);
      expect(await logsOf(pid)).toEqual([expect.objectContaining({ status: 'pending', retry_count: 1 })]);

      deps.clock.advanceMinutes(1);
      await runOk();
      expect(deps.push.sent).toEqual([
        expect.objectContaining({
          token: 'ExponentPushToken[a-1]',
          title: TITLE,
          body: 'Bosch Serie 6: statutory warranty expires in 7 days',
          data: { product_id: pid },
        }),
      ]);
      expect(await logsOf(pid)).toEqual([expect.objectContaining({ status: 'sent', has_sent_at: true })]);
    });

    it('deleting the product between runs means nothing is sent on retry', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      const pid = await statutoryIn(userA, 30);
      deps.push.failTimes(1);

      await runOk();
      expect(forProduct(pid)).toHaveLength(1);

      const del = await db.asUser(userA).rpc('delete_product', { p_product_id: pid });
      expect(del).toMatchObject({ ok: true });

      deps.clock.advanceMinutes(1);
      await runOk();
      expect(forProduct(pid)).toHaveLength(1);
      expect(deps.push.sent).toHaveLength(0);
      expect(await totalLogs()).toBe(0);
      expect(await pushFailed()).toHaveLength(0);
    });
  });
});
