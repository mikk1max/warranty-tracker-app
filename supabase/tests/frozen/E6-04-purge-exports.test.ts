import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFunctionDeps, createTestDb, jpegBytes } from '../support';
import type { FunctionDeps } from '../support';
import { handle } from '../../functions/purge-exports/handler.ts';

type Db = Awaited<ReturnType<typeof createTestDb>>;

const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';
const OLD = '2026-06-14T09:59:00Z'; // 24 h 1 min before NOW
const VERY_OLD = '2026-06-01T00:00:00Z';
const RECENT = '2026-06-14T10:01:00Z'; // 23 h 59 min before NOW
const URL_ = 'http://functions.test/functions/v1/purge-exports';

const cronRequest = (secret?: string) =>
  new Request(URL_, {
    method: 'POST',
    headers:
      secret === undefined
        ? { 'content-type': 'application/json' }
        : { 'content-type': 'application/json', 'x-cron-secret': secret },
    body: '{}',
  });

describe('E6-04 purge-exports Edge Function', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let deps: FunctionDeps;

  beforeEach(async () => {
    db = await createTestDb();
    userA = await db.createUser('e6-04-p-a@example.com');
    userB = await db.createUser('e6-04-p-b@example.com');
    deps = createFunctionDeps(db);
    deps.clock.set(NOW);
  }, 60_000);

  afterEach(async () => {
    await db?.close();
  });

  const put = async (bucket: string, path: string, createdAt: string) => {
    await deps.files.upload(bucket, path, jpegBytes(), bucket === 'exports' ? 'text/csv' : 'image/jpeg');
    deps.files.setCreatedAt(bucket, path, createdAt);
  };

  const has = (bucket: string, path: string) => deps.files.objects.has(`${bucket}/${path}`);

  const register = async (uid: string, receipt: string) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: '2026-03-01', receipt_path: receipt },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const draft = async (uid: string, path: string) => {
    const res = await db.asUser(uid).rpc('create_ocr_draft', { p_raw_image_path: path, p_extracted_data: {} });
    expect(res).toMatchObject({ ok: true, draft_id: expect.any(Number) });
  };

  const storageErrors = async () =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs WHERE flow = 'FLOW_6' AND error_code = 'STORAGE_ERROR'`,
      ),
    )[0].n;

  const run = async (secret: string | undefined = 'test-cron-secret') => {
    const res = await handle(cronRequest(secret), deps);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };

  describe('x-cron-secret', () => {
    it('rejects a missing secret with 401 and deletes nothing', async () => {
      await put('exports', `${userA}/1-old.csv`, OLD);
      await put('receipts', `${userA}/orphan.jpg`, OLD);
      const res = await handle(cronRequest(undefined), deps);
      const status = res.status;
      expect(status).toBe(401);
      expect(has('exports', `${userA}/1-old.csv`)).toBe(true);
      expect(has('receipts', `${userA}/orphan.jpg`)).toBe(true);
    });

    it('rejects a wrong secret with 401 and deletes nothing', async () => {
      await put('exports', `${userA}/1-old.csv`, OLD);
      const { status } = await run('wrong-secret');
      expect(status).toBe(401);
      expect(has('exports', `${userA}/1-old.csv`)).toBe(true);
    });
  });

  describe('exports bucket', () => {
    it('deletes exports older than 24 h and keeps newer ones', async () => {
      await put('exports', `${userA}/1-old.csv`, OLD);
      await put('exports', `${userB}/2-very-old.pdf`, VERY_OLD);
      await put('exports', `${userA}/3-recent.pdf`, RECENT);
      await put('exports', `${userB}/4-now.csv`, NOW);

      const { status, body } = await run();
      expect(status).toBe(200);
      expect(body).toMatchObject({ ok: true });
      expect(Object.values(body).some((v) => typeof v === 'number')).toBe(true);

      expect(has('exports', `${userA}/1-old.csv`)).toBe(false);
      expect(has('exports', `${userB}/2-very-old.pdf`)).toBe(false);
      expect(has('exports', `${userA}/3-recent.pdf`)).toBe(true);
      expect(has('exports', `${userB}/4-now.csv`)).toBe(true);
    });

    it('age is measured against the injected clock', async () => {
      await put('exports', `${userA}/1-recent.csv`, RECENT);
      expect((await run()).status).toBe(200);
      expect(has('exports', `${userA}/1-recent.csv`)).toBe(true);

      deps.clock.advanceMinutes(2);
      expect((await run()).body).toMatchObject({ ok: true });
      expect(has('exports', `${userA}/1-recent.csv`)).toBe(false);
    });

    it('succeeds with empty buckets', async () => {
      const { status, body } = await run();
      expect(status).toBe(200);
      expect(body).toMatchObject({ ok: true });
    });
  });

  describe('receipts bucket', () => {
    it('deletes old orphan receipts and keeps files of products and drafts', async () => {
      const productA = `${userA}/product.jpg`;
      const productB = `${userB}/product.jpg`;
      const draftA = `${userA}/draft.jpg`;
      const orphanA = `${userA}/orphan.jpg`;
      const orphanB = `${userB}/orphan.jpg`;
      const recentOrphan = `${userA}/recent-orphan.jpg`;

      await register(userA, productA);
      await register(userB, productB);
      await draft(userA, draftA);

      await put('receipts', productA, VERY_OLD);
      await put('receipts', productB, OLD);
      await put('receipts', draftA, OLD);
      await put('receipts', orphanA, OLD);
      await put('receipts', orphanB, VERY_OLD);
      await put('receipts', recentOrphan, RECENT);

      const { status, body } = await run();
      expect(status).toBe(200);
      expect(body).toMatchObject({ ok: true });

      expect(has('receipts', productA)).toBe(true);
      expect(has('receipts', productB)).toBe(true);
      expect(has('receipts', draftA)).toBe(true);
      expect(has('receipts', recentOrphan)).toBe(true);
      expect(has('receipts', orphanA)).toBe(false);
      expect(has('receipts', orphanB)).toBe(false);
    });

    it('deletes the receipt of a deleted product once it is older than 24 h', async () => {
      const path = `${userA}/gone.jpg`;
      const id = await register(userA, path);
      expect(await db.asUser(userA).rpc('delete_product', { p_product_id: id })).toMatchObject({ ok: true });
      await put('receipts', path, OLD);

      expect((await run()).status).toBe(200);
      expect(has('receipts', path)).toBe(false);
    });

    it('a referenced old receipt survives repeated runs', async () => {
      const path = `${userA}/kept.jpg`;
      await register(userA, path);
      await put('receipts', path, VERY_OLD);
      await run();
      await run();
      expect(has('receipts', path)).toBe(true);
    });
  });

  describe('storage errors', () => {
    it('a failing remove logs STORAGE_ERROR (FLOW_6) and the run continues', async () => {
      await put('exports', `${userA}/1-old.csv`, OLD);
      await put('receipts', `${userA}/orphan.jpg`, OLD);
      deps.files.failNext('remove');

      const { status, body } = await run();
      expect(status).toBe(200);
      expect(body).toMatchObject({ ok: true });
      expect(await storageErrors()).toBeGreaterThanOrEqual(1);

      const remaining = [has('exports', `${userA}/1-old.csv`), has('receipts', `${userA}/orphan.jpg`)].filter(
        Boolean,
      );
      expect(remaining).toHaveLength(1);

      await run();
      expect(has('exports', `${userA}/1-old.csv`)).toBe(false);
      expect(has('receipts', `${userA}/orphan.jpg`)).toBe(false);
    });

    it('a failing list logs STORAGE_ERROR (FLOW_6) and the other bucket is still purged', async () => {
      await put('exports', `${userA}/1-old.csv`, OLD);
      await put('receipts', `${userA}/orphan.jpg`, OLD);
      deps.files.failNext('list');

      const { status, body } = await run();
      expect(status).toBe(200);
      expect(body).toMatchObject({ ok: true });
      expect(await storageErrors()).toBeGreaterThanOrEqual(1);

      const remaining = [has('exports', `${userA}/1-old.csv`), has('receipts', `${userA}/orphan.jpg`)].filter(
        Boolean,
      );
      expect(remaining).toHaveLength(1);
    });

    it('a successful run writes no STORAGE_ERROR', async () => {
      await put('exports', `${userA}/1-old.csv`, OLD);
      await run();
      expect(await storageErrors()).toBe(0);
    });
  });
});
