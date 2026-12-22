import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Reminder = {
  log_id: number;
  product_id: number;
  brand: string;
  model: string;
  warranty_type: 'commercial' | 'statutory';
  days_remaining: number;
  tokens: string[];
};
type LogRow = {
  notification_id: number;
  warranty_id: number;
  threshold_days: number;
  status: string;
  retry_count: number;
};

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T09:00:00Z';
const DAY_MS = 86_400_000;
const at = (days: number, minutes = 0) =>
  new Date(Date.parse(NOW) + days * DAY_MS + minutes * 60_000).toISOString();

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

describe('E3-02 claim_due_reminders', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  beforeEach(async () => {
    db = await createTestDb({ until: '20260701000004' });
    userA = await db.createUser('e3-02a@example.com');
    userB = await db.createUser('e3-02b@example.com');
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

  const claim = async (now: string): Promise<Reminder[]> => {
    const res = await db.asService().query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz) AS r`, [now]);
    return rows<{ r: unknown }>(res).flatMap(({ r }) => {
      if (Array.isArray(r)) return r as Reminder[];
      if (r && typeof r === 'object' && Array.isArray((r as { items?: unknown }).items))
        return (r as { items: Reminder[] }).items;
      return r == null ? [] : [r as Reminder];
    });
  };

  const forProduct = (list: Reminder[], productId: number) => list.filter((r) => r.product_id === productId);

  const logsOf = async (productId: number, type = 'statutory') =>
    rows<LogRow>(
      await db.query(
        `SELECT l.notification_id::int AS notification_id, l.warranty_id::int AS warranty_id,
                l.threshold_days, l.status::text AS status, l.retry_count
         FROM public.notification_logs l
         JOIN public.warranty_records w ON w.warranty_id = l.warranty_id
         WHERE w.product_id = $1 AND w.type = $2
         ORDER BY l.threshold_days DESC`,
        [productId, type],
      ),
    );

  const totalLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.notification_logs`))[0].n;

  const setLog = (logId: number, sql: string, params: unknown[] = []) =>
    db.query(`UPDATE public.notification_logs SET ${sql} WHERE notification_id = $1`, [logId, ...params]);

  describe('access', () => {
    it('authenticated users and anon cannot call it, and nothing is created', async () => {
      await statutoryIn(userA, 30);
      expect(
        await rejects(() => db.asUser(userA).query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz)`, [NOW])),
      ).toBe(true);
      expect(
        await rejects(() => db.asAnon().query(`SELECT public.claim_due_reminders(p_now => $1::timestamptz)`, [NOW])),
      ).toBe(true);
      expect(await totalLogs()).toBe(0);
    });

    it('service role can call it', async () => {
      await statutoryIn(userA, 30);
      const list = await claim(NOW);
      expect(list).toHaveLength(1);
    });
  });

  describe('new logs', () => {
    it('creates a pending log for the 30-day threshold and returns it with product data and owner tokens', async () => {
      await device(userA, 'ExponentPushToken[a-1]');
      await device(userA, 'ExponentPushToken[a-2]');
      await device(userB, 'ExponentPushToken[b-1]');
      const pid = await statutoryIn(userA, 30, { brand: 'Samsung', model: 'Galaxy S25' });

      const list = await claim(NOW);
      const mine = forProduct(list, pid);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({
        log_id: expect.any(Number),
        product_id: pid,
        brand: 'Samsung',
        model: 'Galaxy S25',
        warranty_type: 'statutory',
        days_remaining: 30,
      });
      expect(mine[0].tokens).toHaveLength(2);
      expect(mine[0].tokens).toEqual(expect.arrayContaining(['ExponentPushToken[a-1]', 'ExponentPushToken[a-2]']));

      const logs = await logsOf(pid);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        notification_id: mine[0].log_id,
        threshold_days: 30,
        status: 'pending',
        retry_count: 0,
      });
    });

    it('owner without devices gets an empty tokens list', async () => {
      await device(userB, 'ExponentPushToken[b-only]');
      const pid = await statutoryIn(userA, 7);
      const mine = forProduct(await claim(NOW), pid);
      expect(mine).toHaveLength(1);
      expect(mine[0].tokens).toEqual([]);
    });

    it('tokens belong only to the product owner', async () => {
      await device(userA, 'ExponentPushToken[a-x]');
      await device(userB, 'ExponentPushToken[b-x]');
      const pa = await statutoryIn(userA, 30);
      const pb = await statutoryIn(userB, 30);
      const list = await claim(NOW);
      expect(forProduct(list, pa)[0].tokens).toEqual(['ExponentPushToken[a-x]']);
      expect(forProduct(list, pb)[0].tokens).toEqual(['ExponentPushToken[b-x]']);
    });

    it.each([
      [31, null],
      [30, 30],
      [20, 30],
      [8, 30],
      [7, 7],
      [3, 7],
      [2, 7],
      [1, 1],
      [0, 1],
      [-1, null],
    ] as Array<[number, number | null]>)('warranty with %i days remaining gets threshold %s', async (days, threshold) => {
      const pid = await statutoryIn(userA, days);
      const mine = forProduct(await claim(NOW), pid);
      const logs = await logsOf(pid);
      if (threshold === null) {
        expect(mine).toHaveLength(0);
        expect(logs).toHaveLength(0);
      } else {
        expect(mine).toHaveLength(1);
        expect(mine[0]).toMatchObject({ days_remaining: days, warranty_type: 'statutory' });
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({ threshold_days: threshold, status: 'pending' });
      }
    });

    it('uses the UTC day of p_now (late evening is still the same day)', async () => {
      const pid = await statutoryIn(userA, 31);
      expect(forProduct(await claim('2026-06-15T23:59:59Z'), pid)).toHaveLength(0);
      const mine = forProduct(await claim('2026-06-16T00:00:00Z'), pid);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ days_remaining: 30 });
    });

    it('commercial and statutory warranties of one product are separate reminders', async () => {
      // statutory 2026-06-22 (7 days); commercial 2026-05-22 (expired)
      const pid = await register(userA, { purchase_date: '2024-06-22', commercial_period_months: 23 });
      const mine = forProduct(await claim(NOW), pid);
      expect(mine).toHaveLength(1);
      expect(mine[0]).toMatchObject({ warranty_type: 'statutory', days_remaining: 7 });

      const pid2 = await register(userA, { purchase_date: '2025-12-31', commercial_period_months: 6 });
      // commercial: 2026-06-30 (month-end clamping) -> 15 days; statutory 2027-12-31 -> none
      const mine2 = forProduct(await claim(NOW), pid2);
      expect(mine2).toHaveLength(1);
      expect(mine2[0]).toMatchObject({ warranty_type: 'commercial', days_remaining: 15 });
      expect(await logsOf(pid2, 'commercial')).toEqual([expect.objectContaining({ threshold_days: 30 })]);
      expect(await logsOf(pid2, 'statutory')).toHaveLength(0);

      const pid3 = await register(userA, { purchase_date: purchaseFor(1), commercial_period_months: 24 });
      // both warranties expire tomorrow
      const mine3 = forProduct(await claim(NOW), pid3);
      expect(mine3).toHaveLength(2);
      expect(mine3.map((r) => r.warranty_type).sort()).toEqual(['commercial', 'statutory']);
      expect(new Set(mine3.map((r) => r.log_id)).size).toBe(2);
      for (const r of mine3) expect(r.days_remaining).toBe(1);
    });

    it('returns each log only once per call', async () => {
      await statutoryIn(userA, 30);
      await statutoryIn(userA, 7);
      await statutoryIn(userB, 1);
      const list = await claim(NOW);
      expect(list).toHaveLength(3);
      expect(new Set(list.map((r) => r.log_id)).size).toBe(3);
      expect(await totalLogs()).toBe(3);
    });
  });

  describe('each threshold once, catch-up', () => {
    it('a repeated call does not create a second log for the same threshold', async () => {
      const pid = await statutoryIn(userA, 30);
      const first = forProduct(await claim(NOW), pid);
      const second = forProduct(await claim(NOW), pid);
      expect(await logsOf(pid)).toHaveLength(1);
      // still pending without next_retry_at (e.g. interrupted run) -> returned again, same log
      expect(second).toHaveLength(1);
      expect(second[0].log_id).toBe(first[0].log_id);
    });

    it('a sent or failed log is not returned and its threshold is not created again', async () => {
      const pid = await statutoryIn(userA, 30);
      const [r] = forProduct(await claim(NOW), pid);
      await setLog(r.log_id, `status = 'sent', sent_at = $2::timestamptz`, [NOW]);
      expect(forProduct(await claim(at(1)), pid)).toHaveLength(0);
      expect(await logsOf(pid)).toHaveLength(1);

      const pid2 = await statutoryIn(userA, 20);
      const [r2] = forProduct(await claim(NOW), pid2);
      await setLog(r2.log_id, `status = 'failed', last_error = 'NO_DEVICE'`);
      expect(forProduct(await claim(at(1)), pid2)).toHaveLength(0);
      expect(await logsOf(pid2)).toHaveLength(1);
    });

    it('walks through thresholds 30, 7 and 1 as days pass, each once', async () => {
      const pid = await statutoryIn(userA, 30);
      const markSent = async (list: Reminder[]) => {
        for (const r of list) await setLog(r.log_id, `status = 'sent', sent_at = now()`);
      };

      let mine = forProduct(await claim(NOW), pid);
      expect(mine).toEqual([expect.objectContaining({ days_remaining: 30 })]);
      await markSent(mine);

      for (const d of [1, 10, 22]) expect(forProduct(await claim(at(d)), pid)).toHaveLength(0);

      mine = forProduct(await claim(at(23)), pid);
      expect(mine).toEqual([expect.objectContaining({ days_remaining: 7 })]);
      await markSent(mine);
      expect(forProduct(await claim(at(24)), pid)).toHaveLength(0);

      mine = forProduct(await claim(at(29)), pid);
      expect(mine).toEqual([expect.objectContaining({ days_remaining: 1 })]);
      await markSent(mine);

      expect(forProduct(await claim(at(30)), pid)).toHaveLength(0);
      expect(forProduct(await claim(at(31)), pid)).toHaveLength(0);

      expect((await logsOf(pid)).map((l) => l.threshold_days)).toEqual([30, 7, 1]);
    });

    it('a skipped day is caught up: only the smallest reached threshold is created', async () => {
      const pid = await statutoryIn(userA, 30);
      // job did not run until 5 days before expiry
      const mine = forProduct(await claim(at(25)), pid);
      expect(mine).toEqual([expect.objectContaining({ days_remaining: 5, warranty_type: 'statutory' })]);
      const logs = await logsOf(pid);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ threshold_days: 7 });
    });

    it('after the 30-day log was sent, missing the 7-day run is caught up on a later day', async () => {
      const pid = await statutoryIn(userA, 30);
      const [r] = forProduct(await claim(NOW), pid);
      await setLog(r.log_id, `status = 'sent', sent_at = now()`);
      // 7 days remaining at at(23); job runs only at at(26) -> 4 days remaining
      const mine = forProduct(await claim(at(26)), pid);
      expect(mine).toEqual([expect.objectContaining({ days_remaining: 4 })]);
      expect((await logsOf(pid)).map((l) => l.threshold_days)).toEqual([30, 7]);
    });
  });

  describe('pending logs due for an attempt', () => {
    it('a pending log left without next_retry_at is returned on the next run with current days_remaining', async () => {
      const pid = await statutoryIn(userA, 30);
      const [r] = forProduct(await claim(NOW), pid);
      const next = forProduct(await claim(at(1)), pid);
      expect(next).toEqual([expect.objectContaining({ log_id: r.log_id, days_remaining: 29 })]);
      expect(await logsOf(pid)).toHaveLength(1);
    });

    it('a scheduled retry is returned only once next_retry_at <= p_now', async () => {
      const pid = await statutoryIn(userA, 7);
      const [r] = forProduct(await claim(NOW), pid);
      await setLog(r.log_id, `retry_count = 1, next_retry_at = $2::timestamptz`, [at(0, 1)]);

      expect(forProduct(await claim(at(0, 0)), pid)).toHaveLength(0);
      expect(forProduct(await claim(new Date(Date.parse(at(0, 1)) - 1000).toISOString()), pid)).toHaveLength(0);

      const due = forProduct(await claim(at(0, 1)), pid);
      expect(due).toEqual([expect.objectContaining({ log_id: r.log_id, days_remaining: 7, warranty_type: 'statutory' })]);
      expect(forProduct(await claim(at(0, 10)), pid)).toEqual([expect.objectContaining({ log_id: r.log_id })]);

      const logs = await logsOf(pid);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({ status: 'pending', retry_count: 1 });
    });

    it('a retry returns the owner tokens as they are now', async () => {
      const pid = await statutoryIn(userA, 7);
      const [r] = forProduct(await claim(NOW), pid);
      expect(r.tokens).toEqual([]);
      await setLog(r.log_id, `retry_count = 1, next_retry_at = $2::timestamptz`, [at(0, 1)]);
      await device(userA, 'ExponentPushToken[late]');
      const [again] = forProduct(await claim(at(0, 2)), pid);
      expect(again.tokens).toEqual(['ExponentPushToken[late]']);
    });

    it('pending logs of expired warranties are not returned', async () => {
      const pid = await statutoryIn(userA, 1);
      const [r] = forProduct(await claim(NOW), pid);
      expect(r).toMatchObject({ days_remaining: 1 });

      // expiry day itself: still active, 0 days remaining
      expect(forProduct(await claim(at(1)), pid)).toEqual([
        expect.objectContaining({ log_id: r.log_id, days_remaining: 0 }),
      ]);

      // day after expiry
      expect(forProduct(await claim(at(2)), pid)).toHaveLength(0);
      await setLog(r.log_id, `retry_count = 2, next_retry_at = $2::timestamptz`, [at(2)]);
      expect(forProduct(await claim(at(2, 5)), pid)).toHaveLength(0);
      expect(await logsOf(pid)).toHaveLength(1);
    });
  });
});
