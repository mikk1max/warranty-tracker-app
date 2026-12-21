import { describe, it, expect, afterEach } from 'vitest';
import { createTestApp, jpegBuffer, multipart } from '../../src/testing/index.js';
import { lockProduct } from '../../src/db/locks.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

let current: TestApp | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

const ALICE = 'alice@example.com';
const BOB = 'bob@example.com';

async function createProduct(t: TestApp, email: string): Promise<number> {
  const mp = multipart(
    { brand: 'Bosch', model: 'Serie 4', purchase_date: '2026-06-01' },
    { receipt: { filename: 'r.jpg', contentType: 'image/jpeg', data: jpegBuffer() } },
  );
  const res = await t.app.inject({
    method: 'POST',
    url: '/products',
    payload: mp.payload,
    headers: { ...t.headers(email), ...mp.headers },
  });
  expect(res.statusCode).toBe(201);
  return res.json().product_id;
}

const userId = async (t: TestApp, email: string): Promise<number> =>
  (await t.db.query('SELECT user_id FROM users WHERE email = $1', [email])).rows[0].user_id;

describe('lockProduct(tx, userId, productId)', () => {
  it("resolves inside a transaction for the owner's product", async () => {
    const t = (current = await createTestApp());
    const id = await createProduct(t, ALICE);
    const alice = await userId(t, ALICE);
    let ok = false;
    await t.db.transaction(async (tx) => {
      await lockProduct(tx, alice, id);
      ok = true;
    });
    expect(ok).toBe(true);
  });

  it("throws PRODUCT_NOT_FOUND (404) for another user's product", async () => {
    const t = (current = await createTestApp());
    const id = await createProduct(t, ALICE);
    await createProduct(t, BOB);
    const bob = await userId(t, BOB);
    await expect(t.db.transaction((tx) => lockProduct(tx, bob, id))).rejects.toMatchObject({
      code: 'PRODUCT_NOT_FOUND',
      httpStatus: 404,
    });
  });

  it('throws PRODUCT_NOT_FOUND (404) for a nonexistent product', async () => {
    const t = (current = await createTestApp());
    await createProduct(t, ALICE);
    const alice = await userId(t, ALICE);
    await expect(t.db.transaction((tx) => lockProduct(tx, alice, 999999))).rejects.toMatchObject({
      code: 'PRODUCT_NOT_FOUND',
      httpStatus: 404,
    });
  });

  it('locks the row with SELECT ... FOR UPDATE', async () => {
    const t = (current = await createTestApp());
    const id = await createProduct(t, ALICE);
    const alice = await userId(t, ALICE);
    const seen: string[] = [];
    await t.db.transaction(async (tx) => {
      const spy = {
        query: (sql: string, params?: unknown[]) => {
          seen.push(sql);
          return tx.query(sql, params);
        },
        transaction: tx.transaction.bind(tx),
      };
      await lockProduct(spy as typeof tx, alice, id);
    });
    expect(seen.some((sql) => /FOR\s+UPDATE/i.test(sql) && /products/i.test(sql))).toBe(true);
  });
});
