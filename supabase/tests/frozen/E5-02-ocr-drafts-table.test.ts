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

describe('E5-02 migration', () => {
  it('20260701000006 can be applied on top of the repairs migration', async () => {
    const db = await createTestDb({ until: '20260701000005' });
    try {
      const applied = await db.migrate({ until: '20260701000006' });
      expect(applied).toEqual(expect.arrayContaining(['20260701000006']));
      const t = rows<{ n: number }>(
        await db.query(
          `SELECT count(*)::int AS n FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = 'ocr_drafts'`,
        ),
      );
      expect(t[0].n).toBe(1);
    } finally {
      await db.close();
    }
  }, 60_000);
});

describe('E5-02 ocr_drafts table', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const createDraft = async (uid: string, path = `${uid}/scan.jpg`, data: Record<string, unknown> = {}) => {
    const res = await db.asUser(uid).rpc('create_ocr_draft', { p_raw_image_path: path, p_extracted_data: data });
    expect(res).toMatchObject({ ok: true, draft_id: expect.any(Number) });
    return res.draft_id as number;
  };

  const register = async (uid: string) => {
    const res = await db.asUser(uid).rpc('register_product', {
      p: { brand: 'Bosch', model: 'Serie 6', purchase_date: '2026-01-15', receipt_path: `${uid}/r.jpg` },
      p_now: NOW,
    });
    expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
    return res.product_id as number;
  };

  const draftRow = async (id: number) =>
    rows<{ user_id: string; status: string; raw_image_path: string; product_id: number | null }>(
      await db.query(
        `SELECT user_id::text AS user_id, status::text AS status, raw_image_path::text AS raw_image_path,
                product_id::int AS product_id
         FROM public.ocr_drafts WHERE draft_id = $1`,
        [id],
      ),
    )[0];

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  it('has the required columns with the right types', async () => {
    const cols = rows<{ column_name: string; data_type: string; is_nullable: string; is_identity: string }>(
      await db.query(
        `SELECT column_name::text AS column_name, data_type::text AS data_type,
                is_nullable::text AS is_nullable, is_identity::text AS is_identity
         FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ocr_drafts'`,
      ),
    );
    const col = (name: string) => cols.find((c) => c.column_name === name);
    expect(col('draft_id')).toMatchObject({ data_type: 'bigint', is_identity: 'YES', is_nullable: 'NO' });
    expect(col('user_id')).toMatchObject({ data_type: 'uuid', is_nullable: 'NO' });
    expect(col('product_id')).toMatchObject({ data_type: 'bigint', is_nullable: 'YES' });
    expect(col('raw_image_path')).toMatchObject({ is_nullable: 'NO' });
    expect(col('extracted_data')).toMatchObject({ data_type: 'jsonb' });
    expect(col('status')).toMatchObject({ is_nullable: 'NO' });
    expect(col('created_at')).toMatchObject({ data_type: 'timestamp with time zone' });
  });

  it('has RLS enabled and cascading foreign keys to products and auth.users', async () => {
    const rls = rows<{ on: boolean }>(
      await db.query(`SELECT relrowsecurity AS on FROM pg_class WHERE oid = 'public.ocr_drafts'::regclass`),
    );
    expect(rls[0].on).toBe(true);
    const fk = rows<{ target: string; del: string }>(
      await db.query(
        `SELECT confrelid::regclass::text AS target, confdeltype::text AS del FROM pg_constraint
         WHERE conrelid = 'public.ocr_drafts'::regclass AND contype = 'f'`,
      ),
    );
    expect(fk.some((f) => f.del === 'c' && /products$/.test(f.target))).toBe(true);
    expect(fk.some((f) => f.del === 'c' && /users$/.test(f.target))).toBe(true);
  });

  it('defaults user_id to auth.uid() and status to pending', async () => {
    const res = rows<{ draft_id: number }>(
      await db
        .asUser(userA)
        .query(
          `INSERT INTO public.ocr_drafts (raw_image_path, extracted_data) VALUES ($1, '{}'::jsonb)
           RETURNING draft_id::int AS draft_id`,
          [`${userA}/direct.jpg`],
        ),
    );
    const row = await draftRow(res[0].draft_id);
    expect(row).toMatchObject({ user_id: userA, status: 'pending', product_id: null });
    const ts = rows<{ has: boolean }>(
      await db.query(`SELECT created_at IS NOT NULL AS has FROM public.ocr_drafts WHERE draft_id = $1`, [
        res[0].draft_id,
      ]),
    );
    expect(ts[0].has).toBe(true);
  });

  it('rejects a status outside pending/confirmed/discarded', async () => {
    const id = await createDraft(userA);
    expect(
      await rejects(() => db.query(`UPDATE public.ocr_drafts SET status = 'bogus' WHERE draft_id = $1`, [id])),
    ).toBe(true);
    for (const s of ['confirmed', 'discarded', 'pending']) {
      await db.query(`UPDATE public.ocr_drafts SET status = $2 WHERE draft_id = $1`, [id, s]);
      expect((await draftRow(id)).status).toBe(s);
    }
  });

  it('product_id is unique: one product per draft', async () => {
    const productId = await register(userA);
    const d1 = await createDraft(userA, `${userA}/u1.jpg`);
    const d2 = await createDraft(userA, `${userA}/u2.jpg`);
    await db.query(`UPDATE public.ocr_drafts SET product_id = $2, status = 'confirmed' WHERE draft_id = $1`, [
      d1,
      productId,
    ]);
    expect(
      await rejects(() =>
        db.query(`UPDATE public.ocr_drafts SET product_id = $2 WHERE draft_id = $1`, [d2, productId]),
      ),
    ).toBe(true);
  });

  it('deleting the product cascades to its draft', async () => {
    const productId = await register(userA);
    const d = await createDraft(userA, `${userA}/cascade.jpg`);
    await db.query(`UPDATE public.ocr_drafts SET product_id = $2, status = 'confirmed' WHERE draft_id = $1`, [
      d,
      productId,
    ]);
    const del = await db.asUser(userA).rpc('delete_product', { p_product_id: productId });
    expect(del).toMatchObject({ ok: true });
    expect(await draftRow(d)).toBeUndefined();
  });

  it('owner sees own drafts; another user and anon see none', async () => {
    const id = await createDraft(userA, `${userA}/visible.jpg`);
    const own = rows<{ draft_id: number }>(
      await db.asUser(userA).query(`SELECT draft_id::int AS draft_id FROM public.ocr_drafts`),
    );
    expect(own.map((r) => r.draft_id)).toContain(id);

    const other = rows<{ draft_id: number }>(
      await db.asUser(userB).query(`SELECT draft_id::int AS draft_id FROM public.ocr_drafts WHERE draft_id = $1`, [id]),
    );
    expect(other).toHaveLength(0);

    let anonRows: unknown[] = [];
    await swallow(async () => {
      anonRows = rows(await db.asAnon().query(`SELECT * FROM public.ocr_drafts`));
    });
    expect(anonRows).toHaveLength(0);
  });

  it("another user cannot update, delete or insert drafts for someone else", async () => {
    const id = await createDraft(userA, `${userA}/guarded.jpg`);

    await swallow(() =>
      db.asUser(userB).query(`UPDATE public.ocr_drafts SET status = 'discarded' WHERE draft_id = $1`, [id]),
    );
    await swallow(() => db.asUser(userB).query(`DELETE FROM public.ocr_drafts WHERE draft_id = $1`, [id]));
    expect(await draftRow(id)).toMatchObject({ status: 'pending', user_id: userA });

    const countA = async () =>
      rows<{ n: number }>(
        await db.query(`SELECT count(*)::int AS n FROM public.ocr_drafts WHERE user_id = $1`, [userA]),
      )[0].n;
    const before = await countA();
    await swallow(() =>
      db
        .asUser(userB)
        .query(`INSERT INTO public.ocr_drafts (user_id, raw_image_path) VALUES ($1, $2)`, [userA, `${userA}/x.jpg`]),
    );
    expect(await countA()).toBe(before);
  });
});
