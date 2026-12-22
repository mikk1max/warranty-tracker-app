import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
type Req = { id: number; url: string; headers: Record<string, string> };

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';
const PURGE_URL = 'http://functions.test/functions/v1/purge-exports';

const rejects = async (fn: () => Promise<unknown>) => {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
};

describe('E6-04 unreferenced_receipt_paths and purge-exports-hourly job', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let productPathA: string;
  let productPathB: string;
  let draftPathA: string;
  let deletedPathA: string;
  let orphanA: string;
  let orphanB: string;

  const register = async (uid: string, receipt: string) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: '2026-03-01', receipt_path: receipt },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e6-04-u-a@example.com');
    userB = await db.createUser('e6-04-u-b@example.com');

    productPathA = `${userA}/product.jpg`;
    productPathB = `${userB}/product.jpg`;
    draftPathA = `${userA}/draft.jpg`;
    deletedPathA = `${userA}/deleted.jpg`;
    orphanA = `${userA}/orphan.jpg`;
    orphanB = `${userB}/orphan.jpg`;

    await register(userA, productPathA);
    await register(userB, productPathB);
    const toDelete = await register(userA, deletedPathA);
    const del = await db.asUser(userA).rpc('delete_product', { p_product_id: toDelete });
    expect(del).toMatchObject({ ok: true });

    const draft = await db
      .asUser(userA)
      .rpc('create_ocr_draft', { p_raw_image_path: draftPathA, p_extracted_data: {} });
    expect(draft).toMatchObject({ ok: true, draft_id: expect.any(Number) });
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  const unreferenced = async (paths: string[]) => {
    const res = rows<{ r: string[] | null }>(
      await db.asService().query('SELECT public.unreferenced_receipt_paths($1::text[]) AS r', [paths]),
    );
    return res[0].r ?? [];
  };

  it('returns only paths used by no product and no draft (all users)', async () => {
    const result = await unreferenced([productPathA, productPathB, draftPathA, deletedPathA, orphanA, orphanB]);
    expect([...result].sort()).toEqual([deletedPathA, orphanA, orphanB].sort());
  });

  it('returns an empty set when every path is referenced', async () => {
    expect(await unreferenced([productPathA, draftPathA])).toHaveLength(0);
  });

  it('returns an empty set for an empty input', async () => {
    expect(await unreferenced([])).toHaveLength(0);
  });

  it('is not executable by authenticated users or anon', async () => {
    expect(
      await rejects(() =>
        db.asUser(userA).query('SELECT public.unreferenced_receipt_paths($1::text[]) AS r', [[orphanA]]),
      ),
    ).toBe(true);
    expect(
      await rejects(() => db.asAnon().query('SELECT public.unreferenced_receipt_paths($1::text[]) AS r', [[orphanA]])),
    ).toBe(true);
  });

  const job = async (name: string) =>
    rows<{ jobname: string; schedule: string; command: string }>(
      await db.query(
        `SELECT jobname::text AS jobname, schedule::text AS schedule, command::text AS command
         FROM cron.job WHERE jobname = $1`,
        [name],
      ),
    );

  it('schedules purge-exports-hourly at 0 * * * *', async () => {
    const j = await job('purge-exports-hourly');
    expect(j).toHaveLength(1);
    expect(j[0]).toMatchObject({ jobname: 'purge-exports-hourly', schedule: '0 * * * *' });
    expect(j[0].command).toContain('invoke_edge_function');
    expect(j[0].command).toContain('purge-exports');
  });

  it('running the job posts to the purge-exports function with x-cron-secret', async () => {
    const before = rows<{ n: number }>(await db.query('SELECT count(*)::int AS n FROM net.http_requests'))[0].n;
    const j = await job('purge-exports-hourly');
    await db.query(j[0].command);
    const reqs = rows<Req>(
      await db.query(
        `SELECT id::int AS id, url::text AS url, headers::jsonb AS headers FROM net.http_requests ORDER BY id`,
      ),
    );
    const fresh = reqs.slice(before);
    expect(fresh).toHaveLength(1);
    expect(fresh[0].url).toBe(PURGE_URL);
    expect(fresh[0].headers).toMatchObject({ 'x-cron-secret': 'test-cron-secret' });
  });

  it('the reminder jobs still exist next to the purge job', async () => {
    expect(await job('send-reminders-daily')).toHaveLength(1);
    expect(await job('send-reminders-retry')).toHaveLength(1);
  });
});
