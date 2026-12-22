import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

describe('E5-02 create_ocr_draft and discard_ocr_draft', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const create = (uid: string, path: string, data: Record<string, unknown> = {}) =>
    db.asUser(uid).rpc('create_ocr_draft', { p_raw_image_path: path, p_extracted_data: data });

  const createOk = async (uid: string, path = `${uid}/scan.jpg`, data: Record<string, unknown> = {}) => {
    const res = await create(uid, path, data);
    expect(res).toMatchObject({ ok: true, draft_id: expect.any(Number) });
    return res.draft_id as number;
  };

  const discard = (uid: string, id: number) => db.asUser(uid).rpc('discard_ocr_draft', { p_draft_id: id });

  const draftRow = async (id: number) =>
    rows<{ user_id: string; status: string; raw_image_path: string; extracted_data: unknown; product_id: number | null }>(
      await db.query(
        `SELECT user_id::text AS user_id, status::text AS status, raw_image_path::text AS raw_image_path,
                extracted_data, product_id::int AS product_id
         FROM public.ocr_drafts WHERE draft_id = $1`,
        [id],
      ),
    )[0];

  const draftCount = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.ocr_drafts`))[0].n;

  const logCount = async (uid: string | null, code: string) =>
    rows<{ n: number }>(
      await db.query(
        `SELECT count(*)::int AS n FROM public.error_logs
         WHERE user_id IS NOT DISTINCT FROM $1::uuid AND flow = 'FLOW_2' AND error_code = $2`,
        [uid, code],
      ),
    )[0].n;

  const totalLogs = async () =>
    rows<{ n: number }>(await db.query(`SELECT count(*)::int AS n FROM public.error_logs`))[0].n;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('a@example.com');
    userB = await db.createUser('b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  describe('create_ocr_draft', () => {
    it('creates a pending draft owned by the caller with the given path and extracted data', async () => {
      const data = { brand: 'Bosch', model: 'Serie 6', purchase_date: '2026-06-01', store_name: 'MediaMarkt' };
      const path = `${userA}/0b8f4c1e-1111-4222-8333-944455556666.jpg`;
      const logsBefore = await totalLogs();
      const id = await createOk(userA, path, data);
      const row = await draftRow(id);
      expect(row).toMatchObject({ user_id: userA, status: 'pending', raw_image_path: path, product_id: null });
      expect(row.extracted_data).toEqual(data);
      expect(await totalLogs()).toBe(logsBefore);
    });

    it('accepts partial or empty extracted data', async () => {
      const partial = await createOk(userA, `${userA}/partial.jpg`, { brand: 'Sony' });
      expect((await draftRow(partial)).extracted_data).toEqual({ brand: 'Sony' });
      const empty = await createOk(userA, `${userA}/empty.png`, {});
      expect((await draftRow(empty)).extracted_data).toEqual({});
    });

    it('returns distinct draft ids for successive drafts', async () => {
      const a = await createOk(userA, `${userA}/one.jpg`);
      const b = await createOk(userA, `${userA}/two.jpg`);
      expect(a).not.toBe(b);
    });

    it.each([
      ['another user folder', (a: string, b: string) => `${b}/scan.jpg`],
      ['no folder', () => 'scan.jpg'],
      ['uid without slash', (a: string) => `${a}scan.jpg`],
      ['empty string', () => ''],
      ['uid nested deeper', (a: string) => `other/${a}/scan.jpg`],
    ])('rejects a path outside <auth.uid()>/ (%s) with IMAGE_INVALID logged in FLOW_2', async (_label, mk) => {
      const path = mk(userA, userB);
      const drafts = await draftCount();
      const logs = await logCount(userA, 'IMAGE_INVALID');
      const res = await create(userA, path, { brand: 'X' });
      expect(res).toMatchObject({ ok: false, code: 'IMAGE_INVALID' });
      expect(await draftCount()).toBe(drafts);
      expect(await logCount(userA, 'IMAGE_INVALID')).toBe(logs + 1);
    });

    it('without a session returns UNAUTHENTICATED (or is refused) and creates nothing', async () => {
      const drafts = await draftCount();
      const logs = await totalLogs();
      let res: unknown;
      try {
        res = await db.asAnon().rpc('create_ocr_draft', { p_raw_image_path: 'x/scan.jpg', p_extracted_data: {} });
      } catch {
        res = undefined;
      }
      if (res !== undefined) expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(await draftCount()).toBe(drafts);
      expect(await totalLogs()).toBe(logs);
    });
  });

  describe('discard_ocr_draft', () => {
    it('sets own pending draft to discarded and keeps the image path and storage object', async () => {
      const path = `${userA}/keep-me.jpg`;
      await db.query(`INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('receipts', $1, $2)`, [path, userA]);
      const id = await createOk(userA, path, { brand: 'Bosch' });
      const logs = await totalLogs();

      const res = await discard(userA, id);
      expect(res).toMatchObject({ ok: true });

      expect(await draftRow(id)).toMatchObject({ status: 'discarded', raw_image_path: path, user_id: userA });
      const obj = rows<{ n: number }>(
        await db.query(`SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'receipts' AND name = $1`, [
          path,
        ]),
      );
      expect(obj[0].n).toBe(1);
      expect(await totalLogs()).toBe(logs);
    });

    it('a second discard of the same draft gives DRAFT_NOT_FOUND', async () => {
      const id = await createOk(userA, `${userA}/twice.jpg`);
      expect(await discard(userA, id)).toMatchObject({ ok: true });
      const logs = await logCount(userA, 'DRAFT_NOT_FOUND');
      expect(await discard(userA, id)).toMatchObject({ ok: false, code: 'DRAFT_NOT_FOUND' });
      expect(await draftRow(id)).toMatchObject({ status: 'discarded' });
      expect(await logCount(userA, 'DRAFT_NOT_FOUND')).toBe(logs + 1);
    });

    it("another user's draft gives DRAFT_NOT_FOUND and stays pending", async () => {
      const id = await createOk(userA, `${userA}/mine.jpg`);
      const logs = await logCount(userB, 'DRAFT_NOT_FOUND');
      expect(await discard(userB, id)).toMatchObject({ ok: false, code: 'DRAFT_NOT_FOUND' });
      expect(await draftRow(id)).toMatchObject({ status: 'pending', user_id: userA });
      expect(await logCount(userB, 'DRAFT_NOT_FOUND')).toBe(logs + 1);
    });

    it('a confirmed draft gives DRAFT_NOT_FOUND and stays confirmed', async () => {
      const id = await createOk(userA, `${userA}/confirmed.jpg`);
      await db.query(`UPDATE public.ocr_drafts SET status = 'confirmed' WHERE draft_id = $1`, [id]);
      const logs = await logCount(userA, 'DRAFT_NOT_FOUND');
      expect(await discard(userA, id)).toMatchObject({ ok: false, code: 'DRAFT_NOT_FOUND' });
      expect(await draftRow(id)).toMatchObject({ status: 'confirmed' });
      expect(await logCount(userA, 'DRAFT_NOT_FOUND')).toBe(logs + 1);
    });

    it('a nonexistent draft gives DRAFT_NOT_FOUND', async () => {
      const logs = await logCount(userA, 'DRAFT_NOT_FOUND');
      expect(await discard(userA, 987654321)).toMatchObject({ ok: false, code: 'DRAFT_NOT_FOUND' });
      expect(await logCount(userA, 'DRAFT_NOT_FOUND')).toBe(logs + 1);
    });

    it('without a session returns UNAUTHENTICATED (or is refused) and changes nothing', async () => {
      const id = await createOk(userA, `${userA}/anon.jpg`);
      const logs = await totalLogs();
      let res: unknown;
      try {
        res = await db.asAnon().rpc('discard_ocr_draft', { p_draft_id: id });
      } catch {
        res = undefined;
      }
      if (res !== undefined) expect(res).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
      expect(await draftRow(id)).toMatchObject({ status: 'pending' });
      expect(await totalLogs()).toBe(logs);
    });
  });
});
