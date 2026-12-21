import { createApiClient } from '../../src/api/client';

const BASE = 'http://api.test';

type Call = { url: string; init: any };

function response(status: number, body?: unknown) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const headers = {
    get: (name: string) => (name.toLowerCase() === 'content-type' && body !== undefined ? 'application/json' : null),
    has: (name: string) => name.toLowerCase() === 'content-type' && body !== undefined,
  };
  const res: any = {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers,
    json: async () => {
      if (body === undefined) throw new SyntaxError('Unexpected end of JSON input');
      return body;
    },
    text: async () => text,
  };
  res.clone = () => res;
  return res;
}

function setup(responses: any[] | ((call: Call) => any), opts: { token?: string | null } = {}) {
  const calls: Call[] = [];
  const queue = Array.isArray(responses) ? [...responses] : null;
  const fetchImpl = jest.fn(async (input: any, init?: any) => {
    const call = { url: typeof input === 'string' ? input : String(input?.url ?? input), init: init ?? {} };
    calls.push(call);
    const next = queue ? queue.shift() : (responses as (c: Call) => any)(call);
    if (next instanceof Error) throw next;
    return next;
  });
  const onUnauthenticated = jest.fn();
  const token = opts.token === undefined ? 'dev:user@example.com' : opts.token;
  const api = createApiClient({
    baseUrl: BASE,
    getToken: async () => token,
    fetchImpl: fetchImpl as any,
    onUnauthenticated,
  });
  return { api, calls, fetchImpl, onUnauthenticated };
}

function header(init: any, name: string): string | null {
  const h = init?.headers;
  if (!h) return null;
  if (typeof h.get === 'function') return h.get(name);
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? h[key] : null;
}

function method(init: any): string {
  return String(init?.method ?? 'GET').toUpperCase();
}

function splitUrl(url: string): { path: string; query: Record<string, string> } {
  const [path, qs = ''] = url.split('?');
  const query: Record<string, string> = {};
  for (const part of qs.split('&').filter(Boolean)) {
    const [k, v = ''] = part.split('=');
    query[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' '));
  }
  return { path, query };
}

function jsonBody(init: any): any {
  expect(typeof init.body).toBe('string');
  return JSON.parse(init.body);
}

const fileInput = { uri: 'file:///tmp/receipt.jpg', name: 'receipt.jpg', type: 'image/jpeg' };

describe('createApiClient: requests', () => {
  it('listProducts sends GET /products with the bearer token and returns the parsed body', async () => {
    const items = [{ product_id: 1, brand: 'Bosch', model: 'S4', purchase_date: '2026-01-10' }];
    const { api, calls } = setup([response(200, items)]);
    const result = await api.listProducts();
    expect(result).toEqual(items);
    expect(calls).toHaveLength(1);
    expect(method(calls[0].init)).toBe('GET');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/products`);
    expect(header(calls[0].init, 'Authorization')).toBe('Bearer dev:user@example.com');
  });

  it('listProducts passes state, q and sort as query parameters', async () => {
    const { api, calls } = setup([response(200, [])]);
    await api.listProducts({ state: 'expiring_soon', q: 'galaxy s', sort: 'brand' });
    const { path, query } = splitUrl(calls[0].url);
    expect(path).toBe(`${BASE}/products`);
    expect(query).toMatchObject({ state: 'expiring_soon', q: 'galaxy s', sort: 'brand' });
  });

  it('getProduct sends GET /products/:id', async () => {
    const details = { product_id: 42, brand: 'Bosch', model: 'S4' };
    const { api, calls } = setup([response(200, details)]);
    await expect(api.getProduct(42)).resolves.toMatchObject(details);
    expect(method(calls[0].init)).toBe('GET');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/products/42`);
  });

  it('createProduct sends multipart POST /products', async () => {
    const { api, calls } = setup([response(201, { product_id: 7 })]);
    const result = await api.createProduct({
      brand: 'Bosch',
      model: 'S4',
      purchase_date: '2026-06-01',
      receipt: fileInput,
    });
    expect(result).toMatchObject({ product_id: 7 });
    expect(method(calls[0].init)).toBe('POST');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/products`);
    expect(typeof calls[0].init.body).not.toBe('string');
    expect(calls[0].init.body).toBeTruthy();
    expect(String(header(calls[0].init, 'Content-Type') ?? '')).not.toMatch(/application\/json/);
    expect(header(calls[0].init, 'Authorization')).toBe('Bearer dev:user@example.com');
  });

  it('updateProduct sends PATCH /products/:id with a JSON body of the patch', async () => {
    const { api, calls } = setup([response(200, { product: { product_id: 3 }, warranties: [] })]);
    await api.updateProduct(3, { brand: 'Miele', store_name: null });
    expect(method(calls[0].init)).toBe('PATCH');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/products/3`);
    expect(header(calls[0].init, 'Content-Type')).toMatch(/application\/json/);
    expect(jsonBody(calls[0].init)).toEqual({ brand: 'Miele', store_name: null });
  });

  it('deleteProduct sends DELETE /products/:id and resolves on 204 without a body', async () => {
    const { api, calls } = setup([response(204)]);
    await expect(api.deleteProduct(3)).resolves.toBeUndefined();
    expect(method(calls[0].init)).toBe('DELETE');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/products/3`);
  });

  it('listRepairs and createRepair use /products/:id/repairs', async () => {
    const { api, calls } = setup([response(200, []), response(201, { repair_id: 9 })]);
    await expect(api.listRepairs(5)).resolves.toEqual([]);
    expect(method(calls[0].init)).toBe('GET');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/products/5/repairs`);

    await expect(api.createRepair(5, { repair_date: '2026-06-10', cost: 120.5 })).resolves.toMatchObject({ repair_id: 9 });
    expect(method(calls[1].init)).toBe('POST');
    expect(splitUrl(calls[1].url).path).toBe(`${BASE}/products/5/repairs`);
    expect(jsonBody(calls[1].init)).toMatchObject({ repair_date: '2026-06-10', cost: 120.5 });
  });

  it('registerDevice sends POST /devices', async () => {
    const { api, calls } = setup([response(201, { device_id: 1 })]);
    await api.registerDevice({ push_token: 'ExponentPushToken[abc]', platform: 'ios' });
    expect(method(calls[0].init)).toBe('POST');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/devices`);
    expect(jsonBody(calls[0].init)).toMatchObject({ push_token: 'ExponentPushToken[abc]', platform: 'ios' });
  });

  it('createOcrDraft sends multipart POST /ocr-drafts and discardOcrDraft posts to /ocr-drafts/:id/discard', async () => {
    const draft = { draft_id: 11, raw_image_url: 'http://files/x.jpg', extracted_data: { brand: 'Bosch' } };
    const { api, calls } = setup([response(201, draft), response(204)]);
    await expect(api.createOcrDraft(fileInput)).resolves.toMatchObject(draft);
    expect(method(calls[0].init)).toBe('POST');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/ocr-drafts`);
    expect(typeof calls[0].init.body).not.toBe('string');

    await expect(api.discardOcrDraft(11)).resolves.toBeUndefined();
    expect(method(calls[1].init)).toBe('POST');
    expect(splitUrl(calls[1].url).path).toBe(`${BASE}/ocr-drafts/11/discard`);
  });

  it('createExport sends POST /exports with product_ids and format', async () => {
    const out = { download_url: 'http://files/e.csv', expires_at: '2026-06-16T10:00:00.000Z' };
    const { api, calls } = setup([response(200, out)]);
    await expect(api.createExport({ product_ids: [1, 2], format: 'csv' })).resolves.toMatchObject(out);
    expect(method(calls[0].init)).toBe('POST');
    expect(splitUrl(calls[0].url).path).toBe(`${BASE}/exports`);
    expect(jsonBody(calls[0].init)).toMatchObject({ product_ids: [1, 2], format: 'csv' });
  });

  it('reads the token for every request', async () => {
    let token = 'dev:a@example.com';
    const calls: Call[] = [];
    const api = createApiClient({
      baseUrl: BASE,
      getToken: async () => token,
      fetchImpl: (async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        return response(200, []);
      }) as any,
    });
    await api.listProducts();
    token = 'dev:b@example.com';
    await api.listProducts();
    expect(header(calls[0].init, 'Authorization')).toBe('Bearer dev:a@example.com');
    expect(header(calls[1].init, 'Authorization')).toBe('Bearer dev:b@example.com');
  });
});

describe('createApiClient: errors', () => {
  it('maps a backend error body to ApiError with code and message', async () => {
    const { api } = setup([response(404, { code: 'PRODUCT_NOT_FOUND', message: 'Product not found' })]);
    const err = await api.getProduct(999).then(
      () => null,
      (e: any) => e,
    );
    expect(err).toMatchObject({ code: 'PRODUCT_NOT_FOUND', message: expect.any(String) });
  });

  it('keeps fields of VALIDATION_ERROR', async () => {
    const { api } = setup([
      response(400, {
        code: 'VALIDATION_ERROR',
        message: 'Invalid input',
        fields: [
          { field: 'brand', message: 'Brand is required' },
          { field: 'purchase_date', message: 'Invalid date' },
        ],
      }),
    ]);
    const err = await api.createProduct({ brand: '', model: 'S4', purchase_date: 'x', receipt: fileInput }).then(
      () => null,
      (e: any) => e,
    );
    expect(err).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(err.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'brand' }),
        expect.objectContaining({ field: 'purchase_date' }),
      ]),
    );
  });

  it.each([
    ['TRANSACTION_FAILED', 500],
    ['UPLOAD_FAILED', 502],
    ['INTERNAL_ERROR', 500],
  ])('maps %s (%i) to ApiError with that code', async (code, status) => {
    const { api } = setup([response(status, { code, message: 'x' })]);
    await expect(api.deleteProduct(1)).rejects.toMatchObject({ code });
  });

  it('a failed fetch becomes ApiError NETWORK_ERROR', async () => {
    const { api, onUnauthenticated } = setup([new TypeError('Network request failed')]);
    const err = await api.listProducts().then(
      () => null,
      (e: any) => e,
    );
    expect(err).toMatchObject({ code: 'NETWORK_ERROR', message: expect.any(String) });
    expect(onUnauthenticated).not.toHaveBeenCalled();
  });

  it('401 calls onUnauthenticated and rejects with UNAUTHENTICATED', async () => {
    const { api, onUnauthenticated } = setup([response(401, { code: 'UNAUTHENTICATED', message: 'No token' })]);
    await expect(api.listProducts()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it('401 without a JSON body still calls onUnauthenticated and rejects with UNAUTHENTICATED', async () => {
    const { api, onUnauthenticated } = setup([response(401)]);
    await expect(api.getProduct(1)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it('non-401 errors do not call onUnauthenticated', async () => {
    const { api, onUnauthenticated } = setup([response(404, { code: 'PRODUCT_NOT_FOUND', message: 'x' })]);
    await expect(api.getProduct(1)).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    expect(onUnauthenticated).not.toHaveBeenCalled();
  });
});
