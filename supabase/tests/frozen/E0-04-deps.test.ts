import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ConsolePush, DevOcr } from '../../functions/_shared/adapters/dev.ts';
import type { Deps, OcrService, PushResult, PushService } from '../../functions/_shared/ports.ts';
import {
  createFunctionDeps,
  createTestDb,
  FakeClock,
  FakeFileStore,
  FakeOcr,
  FakePush,
  jpegBytes,
} from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

describe('E0-04 createFunctionDeps', () => {
  let db: Db;
  let userA: string;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('deps-a@example.com');
  });

  afterAll(async () => {
    await db?.close();
  });

  async function logRows(code: string) {
    return rows<{ user_id: string | null; flow: string; error_code: string }>(
      await db.query(
        `SELECT user_id::text AS user_id, flow, error_code FROM public.error_logs WHERE error_code = $1`,
        [code],
      ),
    );
  }

  it('as a user: rpc runs as that user and userId is the uid', async () => {
    const deps = createFunctionDeps(db, { as: userA });
    const typed: Deps = deps;
    expect(typed.userId).toBe(userA);
    const res = await deps.rpc.call('log_error', { p_flow: 'SYSTEM', p_error_code: 'E004_USER' });
    expect(res).toMatchObject({ ok: true });
    const logged = await logRows('E004_USER');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ user_id: userA, flow: 'SYSTEM', error_code: 'E004_USER' });
  });

  it('without as: rpc runs as service role and userId is null', async () => {
    const deps = createFunctionDeps(db);
    expect(deps.userId).toBeNull();
    const res = await deps.rpc.call('log_error', { p_flow: 'FLOW_4', p_error_code: 'E004_SERVICE' });
    expect(res).toMatchObject({ ok: true });
    const logged = await logRows('E004_SERVICE');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ user_id: null, flow: 'FLOW_4', error_code: 'E004_SERVICE' });
  });

  it('rpc returns domain results such as VALIDATION_ERROR', async () => {
    const deps = createFunctionDeps(db, { as: userA });
    const res = await deps.rpc.call('log_error', { p_flow: '', p_error_code: 'E004_EMPTY' });
    expect(res).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    expect(await logRows('E004_EMPTY')).toHaveLength(0);
  });

  it('cronSecret defaults to test-cron-secret and can be overridden', () => {
    expect(createFunctionDeps(db).cronSecret).toBe('test-cron-secret');
    expect(createFunctionDeps(db, { as: userA }).cronSecret).toBe('test-cron-secret');
    expect(createFunctionDeps(db, { cronSecret: 'other' }).cronSecret).toBe('other');
  });

  it('exposes the fakes', () => {
    const deps = createFunctionDeps(db, { as: userA });
    expect(deps.files).toBeInstanceOf(FakeFileStore);
    expect(deps.ocr).toBeInstanceOf(FakeOcr);
    expect(deps.push).toBeInstanceOf(FakePush);
    expect(deps.clock).toBeInstanceOf(FakeClock);
    // typed access to fake-specific members
    deps.files.failNext('upload');
    deps.ocr.setText('x');
    deps.push.failTimes(1);
    deps.clock.advanceMinutes(1);
    expect(deps.files.objects.size).toBe(0);
    expect(deps.push.sent).toHaveLength(0);
  });

  it('each call gives fresh fakes', async () => {
    const d1 = createFunctionDeps(db);
    const d2 = createFunctionDeps(db);
    await d1.files.upload('receipts', 'u/a.jpg', jpegBytes(), 'image/jpeg');
    expect(d2.files.objects.size).toBe(0);
  });
});

describe('E0-04 dev adapters', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DevOcr returns a non-empty receipt text', async () => {
    const ocr: OcrService = new DevOcr();
    const text = await ocr.recognize(jpegBytes(), 'image/jpeg');
    expect(typeof text).toBe('string');
    expect(text.trim().length).toBeGreaterThan(0);
  });

  it('ConsolePush returns status ok for every message', async () => {
    for (const m of ['log', 'info', 'warn', 'debug'] as const) vi.spyOn(console, m).mockImplementation(() => {});
    const push: PushService = new ConsolePush();
    const res = await push.send([
      { token: 't1', title: 'A', body: 'a', data: { product_id: 1 } },
      { token: 't2', title: 'B', body: 'b', data: { product_id: 2 } },
      { token: 't3', title: 'C', body: 'c', data: { product_id: 3 } },
    ]);
    expect(res).toHaveLength(3);
    for (const t of ['t1', 't2', 't3']) {
      expect(res.find((r: PushResult) => r.token === t)).toMatchObject({ status: 'ok' });
    }
  });

  it('ConsolePush handles an empty batch', async () => {
    const push = new ConsolePush();
    await expect(push.send([])).resolves.toEqual([]);
  });
});
