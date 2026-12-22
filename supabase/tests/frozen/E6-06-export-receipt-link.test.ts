import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFunctionDeps, createTestDb } from '../support';
import type { FunctionDeps } from '../support';
import { handle } from '../../functions/export-products/handler.ts';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const URL_ = 'http://functions.test/functions/v1/export-products';
const NOW = '2026-06-15T10:00:00Z';
const DAY_S = 86400;

const post = (body: unknown) =>
  new Request(URL_, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const link = (bucket: string, path: string) => `https://fake.storage.test/${bucket}/${path}?ttl=${DAY_S}`;

describe('E6-06 export-products signs only receipts inside the user folder', () => {
  let db: Db;
  let userA: string;
  let userB: string;
  let deps: FunctionDeps;
  const ids: Record<string, number> = {};
  const paths: Record<string, string> = {};

  const call = async (body: unknown) => {
    const res = await handle(post(body), deps);
    const json = (await res.json()) as Record<string, any>;
    return { status: res.status, json };
  };

  const exportKeys = () => [...deps.files.objects.keys()].filter((k) => k.startsWith('exports/'));
  const receiptSigns = () => deps.files.signed.filter((s) => s.bucket === 'receipts');

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e6-06-ex-a@example.com');
    userB = await db.createUser('e6-06-ex-b@example.com');

    paths.ok = `${userA}/ok.jpg`;
    paths.foreign = `${userB}/b.jpg`;
    paths.escape = `${userA}/../${userB}/b.jpg`;
    paths.dot = `${userA}/./x.jpg`;
    paths.noSlash = `${userA}x/r.jpg`;

    const reg = await db
      .asUser(userB)
      .rpc('register_product', {
        p: { brand: 'Sony', model: 'B', purchase_date: '2026-02-01', receipt_path: paths.foreign },
        p_now: NOW,
      });
    expect(reg).toMatchObject({ ok: true });

    for (const key of Object.keys(paths)) {
      const res = await db.asUser(userA).rpc('register_product', {
        p: { brand: `Brand-${key}`, model: 'M', purchase_date: '2026-02-01', receipt_path: `${userA}/seed-${key}.jpg` },
        p_now: NOW,
      });
      expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
      ids[key] = res.product_id as number;
    }

    // Deliberately corrupt stored paths: drop path checks and disable triggers as superuser.
    const checks = rows<{ conname: string }>(
      await db.query(
        `SELECT conname FROM pg_constraint
         WHERE conrelid = 'public.products'::regclass AND contype = 'c'
           AND pg_get_constraintdef(oid) ILIKE '%receipt_path%'`,
      ),
    );
    for (const c of checks) {
      await db.query(`ALTER TABLE public.products DROP CONSTRAINT "${c.conname}"`);
    }
    await db.query(`ALTER TABLE public.products DISABLE TRIGGER USER`);
    for (const key of Object.keys(paths)) {
      await db.query(`UPDATE public.products SET receipt_path = $2 WHERE product_id = $1`, [ids[key], paths[key]]);
    }
    await db.query(`ALTER TABLE public.products ENABLE TRIGGER USER`);

    const stored = rows<{ receipt_path: string }>(
      await db.query(`SELECT receipt_path FROM public.products WHERE product_id = $1`, [ids.escape]),
    );
    expect(stored[0].receipt_path).toBe(paths.escape);
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  beforeEach(() => {
    deps = createFunctionDeps(db, { as: userA });
    deps.clock.set(NOW);
  });

  const order = ['ok', 'foreign', 'escape', 'dot', 'noSlash'] as const;

  it('CSV: receipt_link is empty for paths outside <userId>/ or with dot segments, signed for valid ones', async () => {
    const { status, json } = await call({ product_ids: order.map((k) => ids[k]), format: 'csv' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, download_url: expect.any(String) });

    const keys = exportKeys();
    expect(keys).toHaveLength(1);
    const text = new TextDecoder('utf-8').decode(deps.files.objects.get(keys[0]));
    const lines = text.replace(/\n$/, '').split('\n');

    const lineOf = (key: string) => {
      const found = lines.filter((l) => l.startsWith(`Brand-${key},`));
      expect(found).toHaveLength(1);
      return found[0];
    };

    expect(lineOf('ok').endsWith(`,${link('receipts', paths.ok)}`)).toBe(true);
    for (const key of ['foreign', 'escape', 'dot', 'noSlash']) {
      const line = lineOf(key);
      expect(line.endsWith(',')).toBe(true);
      expect(line).not.toContain('fake.storage.test');
    }
  });

  it('CSV: signedUrl is called only for the valid receipt path', async () => {
    await call({ product_ids: order.map((k) => ids[k]), format: 'csv' });
    expect(receiptSigns()).toEqual(
      expect.arrayContaining([{ bucket: 'receipts', path: paths.ok, ttlSeconds: DAY_S }]),
    );
    const signedPaths = receiptSigns().map((s) => s.path);
    for (const key of ['foreign', 'escape', 'dot', 'noSlash']) {
      expect(signedPaths).not.toContain(paths[key]);
    }
    expect(signedPaths.every((p) => p.startsWith(`${userA}/`))).toBe(true);
  });

  it('PDF: signedUrl is never called for a receipt outside the user folder', async () => {
    const { status, json } = await call({ product_ids: order.map((k) => ids[k]), format: 'pdf' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true, download_url: expect.any(String) });

    const signedPaths = receiptSigns().map((s) => s.path);
    expect(signedPaths).toContain(paths.ok);
    for (const key of ['foreign', 'escape', 'dot', 'noSlash']) {
      expect(signedPaths).not.toContain(paths[key]);
    }
  });

  it('a product with only a foreign receipt path still exports successfully', async () => {
    const { status, json } = await call({ product_ids: [ids.escape], format: 'csv' });
    expect(status).toBe(200);
    expect(json).toMatchObject({ ok: true });
    expect(receiptSigns()).toHaveLength(0);
    expect(deps.files.signed).toEqual(
      expect.arrayContaining([expect.objectContaining({ bucket: 'exports', ttlSeconds: DAY_S })]),
    );
  });
});
