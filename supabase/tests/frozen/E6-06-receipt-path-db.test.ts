import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDb } from '../support';

type Db = Awaited<ReturnType<typeof createTestDb>>;
const rows = <T>(res: unknown): T[] => (res as { rows: T[] }).rows;

const NOW = '2026-06-15T10:00:00Z';

describe('E6-06 receipt path prefix validation (database)', () => {
  let db: Db;
  let userA: string;
  let userB: string;

  const base = (over: Record<string, unknown> = {}) => ({
    brand: 'Bosch',
    model: 'Serie 6',
    purchase_date: '2026-03-01',
    ...over,
  });

  const reg = (uid: string, p: Record<string, unknown>) =>
    db.asUser(uid).rpc('register_product', { p, p_now: NOW });

  const productCount = async (uid: string) =>
    rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.products WHERE user_id = $1`, [uid]),
    )[0].n;

  const draftCount = async (uid: string) =>
    rows<{ n: number }>(
      await db.query(`SELECT count(*)::int AS n FROM public.ocr_drafts WHERE user_id = $1`, [uid]),
    )[0].n;

  const receiptPathOf = async (id: number) =>
    rows<{ receipt_path: string }>(
      await db.query(`SELECT receipt_path FROM public.products WHERE product_id = $1`, [id]),
    )[0].receipt_path;

  beforeAll(async () => {
    db = await createTestDb();
    userA = await db.createUser('e6-06-db-a@example.com');
    userB = await db.createUser('e6-06-db-b@example.com');
  }, 60_000);

  afterAll(async () => {
    await db?.close();
  });

  const invalidPaths: [string, (a: string, b: string) => string][] = [
    ['empty segment in the middle', (a) => `${a}//r.jpg`],
    ['trailing empty segment', (a) => `${a}/r.jpg/`],
    ['only the user folder', (a) => `${a}/`],
    ['dot segment', (a) => `${a}/./r.jpg`],
    ['dot-dot segment escaping to another user', (a, b) => `${a}/../${b}/r.jpg`],
    ['dot-dot segment inside the user folder', (a) => `${a}/sub/../r.jpg`],
    ['trailing dot-dot segment', (a) => `${a}/sub/..`],
    ['trailing dot segment', (a) => `${a}/sub/.`],
    ['another user folder', (_a, b) => `${b}/r.jpg`],
    ['no user folder', () => 'r.jpg'],
    ['leading slash', (a) => `/${a}/r.jpg`],
    ['user id without slash', (a) => `${a}r.jpg`],
  ];

  describe('register_product', () => {
    it.each(invalidPaths)(
      'rejects receipt_path with %s as VALIDATION_ERROR on receipt and creates nothing',
      async (_label, mk) => {
        const before = await productCount(userA);
        const res = await reg(userA, base({ receipt_path: mk(userA, userB) }));
        expect(res).toMatchObject({
          ok: false,
          code: 'VALIDATION_ERROR',
          fields: expect.arrayContaining([expect.objectContaining({ field: 'receipt' })]),
        });
        expect(await productCount(userA)).toBe(before);
      },
    );

    it.each([
      ['a plain file', (a: string) => `${a}/r.jpg`],
      ['a nested folder', (a: string) => `${a}/sub/r.jpg`],
      ['dots inside a file name', (a: string) => `${a}/v1..2.jpg`],
      ['dots inside a folder name', (a: string) => `${a}/a.b/r.jpg`],
    ])('accepts a receipt_path with %s and stores it unchanged', async (_label, mk) => {
      const path = mk(userA);
      const res = await reg(userA, base({ receipt_path: path }));
      expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
      expect(await receiptPathOf(res.product_id as number)).toBe(path);
    });

    it('still registers with a draft_id whose image is in the user folder', async () => {
      const path = `${userA}/draft-ok.jpg`;
      const draft = await db
        .asUser(userA)
        .rpc('create_ocr_draft', { p_raw_image_path: path, p_extracted_data: {} });
      expect(draft).toMatchObject({ ok: true, draft_id: expect.any(Number) });
      const res = await reg(userA, base({ draft_id: draft.draft_id }));
      expect(res).toMatchObject({ ok: true, product_id: expect.any(Number) });
      expect(await receiptPathOf(res.product_id as number)).toBe(path);
    });
  });

  describe('update_product keeps its behaviour', () => {
    it('still updates editable fields and keeps the stored receipt_path', async () => {
      const created = await reg(userA, base({ receipt_path: `${userA}/upd.jpg` }));
      expect(created).toMatchObject({ ok: true });
      const id = created.product_id as number;

      const ok = await db
        .asUser(userA)
        .rpc('update_product', { p_product_id: id, p: { brand: 'Siemens' }, p_now: NOW });
      expect(ok).toMatchObject({ ok: true, product: expect.objectContaining({ brand: 'Siemens' }) });

      const bad = await db
        .asUser(userA)
        .rpc('update_product', { p_product_id: id, p: { receipt_path: `${userA}/../${userB}/r.jpg` }, p_now: NOW });
      expect(bad).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
      expect(await receiptPathOf(id)).toBe(`${userA}/upd.jpg`);
    });

    it("another user's product still gives PRODUCT_NOT_FOUND", async () => {
      const created = await reg(userA, base({ receipt_path: `${userA}/iso.jpg` }));
      const res = await db
        .asUser(userB)
        .rpc('update_product', { p_product_id: created.product_id, p: { brand: 'X' }, p_now: NOW });
      expect(res).toMatchObject({ ok: false, code: 'PRODUCT_NOT_FOUND' });
    });
  });

  describe('table constraints', () => {
    it.each(invalidPaths)('products rejects receipt_path with %s even for the superuser', async (_label, mk) => {
      await expect(
        db.query(
          `INSERT INTO public.products (user_id, brand, model, purchase_date, receipt_path)
           VALUES ($1, 'Raw', 'R', '2026-01-01', $2)`,
          [userA, mk(userA, userB)],
        ),
      ).rejects.toThrow();
    });

    it('products rejects changing receipt_path to another user folder even for the superuser', async () => {
      const created = await reg(userA, base({ receipt_path: `${userA}/fixed.jpg` }));
      const id = created.product_id as number;
      await expect(
        db.query(`UPDATE public.products SET receipt_path = $2 WHERE product_id = $1`, [id, `${userB}/fixed.jpg`]),
      ).rejects.toThrow();
      expect(await receiptPathOf(id)).toBe(`${userA}/fixed.jpg`);
    });

    it.each(invalidPaths)('ocr_drafts rejects raw_image_path with %s even for the superuser', async (_label, mk) => {
      await expect(
        db.query(`INSERT INTO public.ocr_drafts (user_id, raw_image_path) VALUES ($1, $2)`, [userA, mk(userA, userB)]),
      ).rejects.toThrow();
    });
  });

  describe('create_ocr_draft', () => {
    it.each([
      ['empty segment', (a: string) => `${a}//scan.jpg`],
      ['dot segment', (a: string) => `${a}/./scan.jpg`],
      ['dot-dot segment', (a: string, b: string) => `${a}/../${b}/scan.jpg`],
    ])('rejects a raw_image_path with %s as IMAGE_INVALID without creating a draft', async (_label, mk) => {
      const before = await draftCount(userA);
      const res = await db
        .asUser(userA)
        .rpc('create_ocr_draft', { p_raw_image_path: mk(userA, userB), p_extracted_data: {} });
      expect(res).toMatchObject({ ok: false, code: 'IMAGE_INVALID' });
      expect(await draftCount(userA)).toBe(before);
    });
  });
});
