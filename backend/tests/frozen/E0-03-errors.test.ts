import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../../src/errors.js';
import { createTestApp, faultyDb } from '../../src/testing/index.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

type LogRow = {
  error_id: number;
  user_id: number | null;
  flow: string;
  error_code: string;
  message: string | null;
  context: Record<string, unknown> | null;
};

const SYSTEM_ROUTE = '/__e003/error';

function routes(app: FastifyInstance) {
  app.get(SYSTEM_ROUTE, async (req) => {
    const q = req.query as { code?: string; status?: string; fields?: string };
    if (q.fields) {
      throw new AppError(q.code ?? 'VALIDATION_ERROR', Number(q.status ?? 400), 'Invalid input', [
        { field: q.fields, message: 'Bad value' },
      ]);
    }
    throw new AppError(q.code ?? 'PRODUCT_NOT_FOUND', Number(q.status ?? 404), 'Something failed');
  });
  app.get('/__e003/crash', async () => {
    throw new Error('unexpected boom');
  });
  app.get('/__e003/crash-sync', () => {
    throw new TypeError('sync boom');
  });
  app.get('/__e003/reject', async () => {
    return Promise.reject(new RangeError('rejected'));
  });
  app.get('/__e003/unauth', async () => {
    throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
  });
  app.post('/__e003/echo', async (req) => ({ received: req.body }));
  app.post('/products/:id/repairs/__e003-echo', async (req) => ({ received: req.body }));
  app.get('/ocr-drafts/__e003-error', async () => {
    throw new AppError('DRAFT_NOT_FOUND', 404, 'Draft not found');
  });
  app.get('/devices/__e003-error', async () => {
    throw new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
  });
  app.get('/products/:id/repairs/__e003-error', async () => {
    throw new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
  });
}

let current: TestApp | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

async function setup(opts: Parameters<typeof createTestApp>[0] = {}): Promise<TestApp> {
  current = await createTestApp({ configure: routes, ...opts });
  return current;
}

async function logs(t: TestApp): Promise<LogRow[]> {
  const { rows } = await t.db.query<LogRow>(
    'SELECT error_id, user_id, flow, error_code, message, context FROM error_logs ORDER BY error_id',
  );
  return rows;
}

async function userId(t: TestApp, email = 'user@example.com'): Promise<number> {
  const { rows } = await t.db.query<{ user_id: number }>('SELECT user_id FROM users WHERE auth_id = $1', [
    `dev:${email}`,
  ]);
  expect(rows).toHaveLength(1);
  return Number(rows[0].user_id);
}

function ctx(row: LogRow): Record<string, unknown> {
  const c = row.context;
  return (typeof c === 'string' ? JSON.parse(c) : c) as Record<string, unknown>;
}

describe('AppError', () => {
  it('is an Error carrying code, httpStatus, message and optional fields', () => {
    const plain = new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
    expect(plain).toBeInstanceOf(Error);
    expect(plain).toBeInstanceOf(AppError);
    expect(plain).toMatchObject({ code: 'PRODUCT_NOT_FOUND', httpStatus: 404, message: 'Product not found' });
    expect(plain.fields).toBeUndefined();

    const withFields = new AppError('VALIDATION_ERROR', 400, 'Invalid', [{ field: 'brand', message: 'Required' }]);
    expect(withFields).toMatchObject({
      code: 'VALIDATION_ERROR',
      httpStatus: 400,
      fields: [expect.objectContaining({ field: 'brand' })],
    });
  });
});

describe('central error handler: AppError responses', () => {
  it.each([
    ['PRODUCT_NOT_FOUND', 404],
    ['DRAFT_NOT_FOUND', 404],
    ['IMAGE_INVALID', 400],
    ['UPLOAD_FAILED', 502],
    ['OCR_FAILED', 502],
    ['OCR_UNREADABLE', 422],
    ['WARRANTY_NOT_FOUND', 500],
    ['TRANSACTION_FAILED', 500],
    ['DB_ERROR', 500],
    ['EXPORT_EMPTY', 422],
    ['EXPORT_GENERATION_FAILED', 500],
    ['STORAGE_ERROR', 502],
  ])('returns %s with HTTP %i and {code,message}', async (code, status) => {
    const t = await setup();
    const res = await t.app.inject({
      method: 'GET',
      url: `${SYSTEM_ROUTE}?code=${code}&status=${status}`,
      headers: t.headers(),
    });
    expect(res.statusCode).toBe(status);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const body = res.json();
    expect(body).toMatchObject({ code, message: expect.any(String) });
    expect(body.fields).toBeUndefined();
  });

  it('returns VALIDATION_ERROR with fields as a list of {field,message}', async () => {
    const t = await setup();
    const res = await t.app.inject({
      method: 'GET',
      url: `${SYSTEM_ROUTE}?code=VALIDATION_ERROR&status=400&fields=brand`,
      headers: t.headers(),
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.any(String),
      fields: expect.arrayContaining([
        expect.objectContaining({ field: 'brand', message: expect.any(String) }),
      ]),
    });
  });
});

describe('central error handler: error_logs', () => {
  it('writes one error_logs row with user_id, flow, error_code, message and request_id', async () => {
    const t = await setup();
    const res = await t.app.inject({
      method: 'GET',
      url: `${SYSTEM_ROUTE}?code=PRODUCT_NOT_FOUND&status=404`,
      headers: t.headers(),
    });
    expect(res.statusCode).toBe(404);
    const rows = await logs(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      flow: 'SYSTEM',
      error_code: 'PRODUCT_NOT_FOUND',
      message: expect.any(String),
    });
    expect(Number(rows[0].user_id)).toBe(await userId(t));
    const c = ctx(rows[0]);
    expect(c).toBeTruthy();
    expect(c.request_id).toBeDefined();
    expect(c.request_id).not.toBeNull();
    expect(String(c.request_id).length).toBeGreaterThan(0);
  });

  it('uses a distinct request_id per request', async () => {
    const t = await setup();
    await t.app.inject({ method: 'GET', url: SYSTEM_ROUTE, headers: t.headers() });
    await t.app.inject({ method: 'GET', url: SYSTEM_ROUTE, headers: t.headers() });
    const rows = await logs(t);
    expect(rows).toHaveLength(2);
    expect(String(ctx(rows[0]).request_id)).not.toBe(String(ctx(rows[1]).request_id));
  });

  it('logs the requesting user, not another one', async () => {
    const t = await setup();
    await t.app.inject({ method: 'GET', url: SYSTEM_ROUTE, headers: t.headers('alice@example.com') });
    await t.app.inject({ method: 'GET', url: SYSTEM_ROUTE, headers: t.headers('bob@example.com') });
    const rows = await logs(t);
    expect(rows).toHaveLength(2);
    expect(Number(rows[0].user_id)).toBe(await userId(t, 'alice@example.com'));
    expect(Number(rows[1].user_id)).toBe(await userId(t, 'bob@example.com'));
  });

  it('logs VALIDATION_ERROR thrown as AppError', async () => {
    const t = await setup();
    await t.app.inject({
      method: 'GET',
      url: `${SYSTEM_ROUTE}?code=VALIDATION_ERROR&status=400&fields=model`,
      headers: t.headers(),
    });
    const rows = await logs(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ flow: 'SYSTEM', error_code: 'VALIDATION_ERROR' });
  });

  it.each([
    ['/ocr-drafts/__e003-error', 'FLOW_2', 'DRAFT_NOT_FOUND'],
    ['/devices/__e003-error', 'FLOW_4', 'PRODUCT_NOT_FOUND'],
    ['/products/42/repairs/__e003-error', 'FLOW_5', 'PRODUCT_NOT_FOUND'],
    [SYSTEM_ROUTE, 'SYSTEM', 'PRODUCT_NOT_FOUND'],
  ])('maps route %s to flow %s', async (url, flow, code) => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url, headers: t.headers() });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code });
    const rows = await logs(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ flow, error_code: code });
    expect(Number(rows[0].user_id)).toBe(await userId(t));
  });

  it('does not log UNAUTHENTICATED from the auth middleware', async () => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url: SYSTEM_ROUTE });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    const bad = await t.app.inject({
      method: 'GET',
      url: SYSTEM_ROUTE,
      headers: { authorization: 'Bearer nope' },
    });
    expect(bad.statusCode).toBe(401);
    expect(await logs(t)).toHaveLength(0);
  });

  it('does not log UNAUTHENTICATED thrown as AppError from a route', async () => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url: '/__e003/unauth', headers: t.headers() });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(await logs(t)).toHaveLength(0);
  });

  it('still returns the AppError response when writing to error_logs fails', async () => {
    const t = await setup({ wrapDb: (db) => faultyDb(db, { failOn: /error_logs/i }) });
    const res = await t.app.inject({
      method: 'GET',
      url: `${SYSTEM_ROUTE}?code=PRODUCT_NOT_FOUND&status=404`,
      headers: t.headers(),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(await logs(t)).toHaveLength(0);
  });
});

describe('central error handler: unexpected errors', () => {
  it.each(['/__e003/crash', '/__e003/crash-sync', '/__e003/reject'])(
    'maps a non-AppError from %s to 500 INTERNAL_ERROR and logs it',
    async (url) => {
      const t = await setup();
      const res = await t.app.inject({ method: 'GET', url, headers: t.headers() });
      expect(res.statusCode).toBe(500);
      const body = res.json();
      expect(body).toMatchObject({ code: 'INTERNAL_ERROR', message: expect.any(String) });
      expect(body.fields).toBeUndefined();
      const rows = await logs(t);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ flow: 'SYSTEM', error_code: 'INTERNAL_ERROR' });
      expect(Number(rows[0].user_id)).toBe(await userId(t));
      expect(ctx(rows[0]).request_id).toBeDefined();
    },
  );
});

describe('central error handler: invalid JSON body', () => {
  it.each([
    ['malformed JSON', '{"brand": '],
    ['trailing garbage', '{"a":1}}'],
    ['empty body', ''],
  ])('returns 400 VALIDATION_ERROR on field "body" for %s', async (_name, payload) => {
    const t = await setup();
    const res = await t.app.inject({
      method: 'POST',
      url: '/__e003/echo',
      headers: { ...t.headers(), 'content-type': 'application/json' },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      code: 'VALIDATION_ERROR',
      fields: expect.arrayContaining([expect.objectContaining({ field: 'body' })]),
    });
  });

  it('logs invalid JSON as VALIDATION_ERROR with the flow of the route', async () => {
    const t = await setup();
    const res = await t.app.inject({
      method: 'POST',
      url: '/products/7/repairs/__e003-echo',
      headers: { ...t.headers(), 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ code: 'VALIDATION_ERROR' });
    const rows = await logs(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ flow: 'FLOW_5', error_code: 'VALIDATION_ERROR' });
    expect(Number(rows[0].user_id)).toBe(await userId(t));
  });

  it('accepts valid JSON on the same route', async () => {
    const t = await setup();
    const res = await t.app.inject({
      method: 'POST',
      url: '/__e003/echo',
      headers: { ...t.headers(), 'content-type': 'application/json' },
      payload: JSON.stringify({ a: 1 }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ received: { a: 1 } });
    expect(await logs(t)).toHaveLength(0);
  });
});

describe('unknown routes', () => {
  it.each([
    ['GET', '/__e003/does-not-exist'],
    ['POST', '/__e003/nope/deeper'],
    ['DELETE', '/__e003/echo'],
  ])('%s %s returns 404 ROUTE_NOT_FOUND and is not logged', async (method, url) => {
    const t = await setup();
    const res = await t.app.inject({
      method: method as 'GET' | 'POST' | 'DELETE',
      url,
      headers: t.headers(),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'ROUTE_NOT_FOUND', message: expect.any(String) });
    expect(await logs(t)).toHaveLength(0);
  });

  it('keeps /health working', async () => {
    const t = await setup();
    const res = await t.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'ok' });
  });
});
