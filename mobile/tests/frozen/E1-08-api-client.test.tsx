import { createApiClient } from '../../src/api/client';
import type { SupabaseLike } from '../../src/api/supabaseLike';
import { ApiError } from '../../src/api/types';
import { optimizeReceipt } from '../../src/receipts/optimize';
import { readFileBytes } from '../../src/receipts/readBytes';

jest.mock('../../src/receipts/optimize', () => ({
  optimizeReceipt: jest.fn(),
}));

jest.mock('../../src/receipts/readBytes', () => ({
  readFileBytes: jest.fn(),
}));

const USER_ID = '11111111-2222-4333-8444-555555555555';
const UUID_JPG = /^11111111-2222-4333-8444-555555555555\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i;
const TWO_MB = 2 * 1024 * 1024;

const optimizeMock = optimizeReceipt as unknown as jest.Mock;
const readBytesMock = readFileBytes as unknown as jest.Mock;

function bytes(signature: number[], size: number): ArrayBuffer {
  const arr = new Uint8Array(size);
  arr.set(signature.slice(0, size));
  return arr.buffer;
}
const JPEG_SIG = [0xff, 0xd8, 0xff, 0xe0];
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const GIF_SIG = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

type RpcHandler = (args: any) => any;
type Outcome = { data: any; error: any } | Error;

function makeFake() {
  const events: string[] = [];
  const rpcHandlers: Record<string, RpcHandler> = {};
  const invokeHandlers: Record<string, (body: any) => Outcome> = {};
  const storageOutcome: { upload?: Outcome; remove?: Outcome } = {};
  let session: { user: { id: string } } | null = { user: { id: USER_ID } };

  const rpc = jest.fn(async (name: string, args?: any) => {
    events.push(`rpc:${name}`);
    const h = rpcHandlers[name];
    const result = h ? h(args) : { ok: true };
    if (result instanceof Error) throw result;
    return { data: result, error: null, status: 200, statusText: 'OK', count: null };
  });

  const invoke = jest.fn(async (name: string, options?: any) => {
    events.push(`invoke:${name}`);
    const h = invokeHandlers[name];
    const out = h ? h(options?.body) : { data: { ok: true }, error: null };
    if (out instanceof Error) throw out;
    return out;
  });

  const upload = jest.fn(async (path: string, _body: any, _opts?: any) => {
    events.push(`upload:${path}`);
    const out = storageOutcome.upload;
    if (out instanceof Error) throw out;
    if (out) return out;
    return { data: { path, id: 'obj-1', fullPath: `receipts/${path}` }, error: null };
  });

  const remove = jest.fn(async (paths: string[]) => {
    events.push(`remove:${paths.join(',')}`);
    const out = storageOutcome.remove;
    if (out instanceof Error) throw out;
    if (out) return out;
    return { data: paths.map((name) => ({ name })), error: null };
  });

  const createSignedUrl = jest.fn(async (path: string, expiresIn: number) => ({
    data: { signedUrl: `https://signed.test/receipts/${path}?ttl=${expiresIn}` },
    error: null,
  }));

  const buckets: string[] = [];
  const from = jest.fn((bucket: string) => {
    buckets.push(bucket);
    return { upload, remove, createSignedUrl };
  });

  const auth = {
    getSession: jest.fn(async () => ({ data: { session }, error: null })),
    getUser: jest.fn(async () =>
      session ? { data: { user: session.user }, error: null } : { data: { user: null }, error: { message: 'Auth session missing!', status: 401 } },
    ),
    onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    signOut: jest.fn(async () => ({ error: null })),
  };

  const supabase = { rpc, functions: { invoke }, storage: { from }, auth };

  return {
    supabase: supabase as unknown as SupabaseLike,
    rpc,
    invoke,
    upload,
    remove,
    createSignedUrl,
    from,
    buckets,
    auth,
    events,
    onRpc(name: string, h: RpcHandler) {
      rpcHandlers[name] = h;
    },
    onInvoke(name: string, h: (body: any) => Outcome) {
      invokeHandlers[name] = h;
    },
    failUpload(out: Outcome) {
      storageOutcome.upload = out;
    },
    failRemove(out: Outcome) {
      storageOutcome.remove = out;
    },
    signOutSession() {
      session = null;
    },
    rpcCalls(name: string) {
      return rpc.mock.calls.filter((c) => c[0] === name).map((c) => c[1]);
    },
  };
}

async function catchError(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error('expected promise to reject');
}

const pickerFile = { uri: 'file:///picked/IMG_0001.HEIC', name: 'IMG_0001.HEIC', type: 'image/heic' };
const optimizedFile = { uri: 'file:///cache/optimized.jpg', name: 'IMG_0001.jpg', type: 'image/jpeg' };

const productInput = {
  brand: 'Acme',
  model: 'X-100',
  purchase_date: '2026-06-01',
  store_name: 'Acme Store',
  commercial_period_months: 36,
};

beforeEach(() => {
  optimizeMock.mockReset();
  readBytesMock.mockReset();
  optimizeMock.mockImplementation(async () => optimizedFile);
  readBytesMock.mockImplementation(async () => bytes(JPEG_SIG, 300 * 1024));
});

describe('E1-08 createApiClient: RPC mapping', () => {
  it('listProducts calls list_products with p_state, p_q, p_sort and returns items', async () => {
    const fake = makeFake();
    fake.onRpc('list_products', () => ({
      ok: true,
      items: [
        { product_id: 2, brand: 'Bosch', model: 'S4', nearest_expiry_date: null, days_remaining: null, badge: null },
        { product_id: 1, brand: 'Acme', model: 'X-100', nearest_expiry_date: null, days_remaining: null, badge: null },
      ],
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const items = await api.listProducts({ state: 'active', q: 'acme', sort: 'brand' });

    expect(fake.rpc).toHaveBeenCalledWith(
      'list_products',
      expect.objectContaining({ p_state: 'active', p_q: 'acme', p_sort: 'brand' }),
    );
    expect(fake.rpcCalls('list_products')[0]).not.toHaveProperty('p_now');
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ product_id: 2, brand: 'Bosch', model: 'S4' });
    expect(items[1]).toMatchObject({ product_id: 1, brand: 'Acme', model: 'X-100' });
  });

  it('listProducts without params calls list_products', async () => {
    const fake = makeFake();
    fake.onRpc('list_products', () => ({ ok: true, items: [] }));
    const api = createApiClient({ supabase: fake.supabase });

    await expect(api.listProducts()).resolves.toEqual([]);
    expect(fake.rpc).toHaveBeenCalledWith('list_products', expect.anything());
  });

  it('getProduct calls get_product, signs receipt_path for 900 s and defaults missing E1 fields', async () => {
    const fake = makeFake();
    const receiptPath = `${USER_ID}/0b7c1f0e-1111-4222-8333-444455556666.jpg`;
    fake.onRpc('get_product', () => ({
      ok: true,
      product: {
        product_id: 5,
        brand: 'Acme',
        model: 'X-100',
        serial_number: null,
        store_name: 'Acme Store',
        purchase_date: '2026-06-01',
        created_at: '2026-06-01T10:00:00Z',
        receipt_path: receiptPath,
      },
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const product = await api.getProduct(5);

    expect(fake.rpc).toHaveBeenCalledWith('get_product', expect.objectContaining({ p_product_id: 5 }));
    expect(fake.rpcCalls('get_product')[0]).not.toHaveProperty('p_now');
    expect(fake.from).toHaveBeenCalledWith('receipts');
    expect(fake.createSignedUrl).toHaveBeenCalledWith(receiptPath, 900);
    expect(product).toMatchObject({
      product_id: 5,
      brand: 'Acme',
      model: 'X-100',
      serial_number: null,
      store_name: 'Acme Store',
      purchase_date: '2026-06-01',
      receipt_url: `https://signed.test/receipts/${receiptPath}?ttl=900`,
      warranties: [],
      last_service_date: null,
    });
  });

  it('getProduct keeps warranties and last_service_date when the RPC returns them', async () => {
    const fake = makeFake();
    const warranty = {
      type: 'statutory',
      period_months: 24,
      expiry_date: '2028-06-01',
      remaining_days: 700,
      state: 'active',
      terms: null,
    };
    fake.onRpc('get_product', () => ({
      ok: true,
      product: {
        product_id: 6,
        brand: 'Acme',
        model: 'X-100',
        serial_number: null,
        store_name: null,
        purchase_date: '2026-06-01',
        created_at: '2026-06-01T10:00:00Z',
        receipt_path: `${USER_ID}/r.jpg`,
        warranties: [warranty],
        last_service_date: '2026-09-01',
      },
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const product = await api.getProduct(6);

    expect(product.warranties).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'statutory', expiry_date: '2028-06-01' })]));
    expect(product.last_service_date).toBe('2026-09-01');
  });

  it('getProduct maps {ok:false, code} to ApiError', async () => {
    const fake = makeFake();
    fake.onRpc('get_product', () => ({ ok: false, code: 'PRODUCT_NOT_FOUND' }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.getProduct(999));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('PRODUCT_NOT_FOUND');
    expect(fake.createSignedUrl).not.toHaveBeenCalled();
  });

  it('updateProduct calls update_product with p_product_id and p, returns product and warranties', async () => {
    const fake = makeFake();
    fake.onRpc('update_product', () => ({
      ok: true,
      product: {
        product_id: 3,
        brand: 'NewBrand',
        model: 'X-100',
        serial_number: null,
        store_name: null,
        purchase_date: '2026-06-01',
        created_at: '2026-06-01T10:00:00Z',
        receipt_path: `${USER_ID}/r.jpg`,
      },
      warranties: [],
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const result = await api.updateProduct(3, { brand: 'NewBrand', store_name: null });

    expect(fake.rpc).toHaveBeenCalledWith(
      'update_product',
      expect.objectContaining({ p_product_id: 3, p: expect.objectContaining({ brand: 'NewBrand', store_name: null }) }),
    );
    expect(result.product).toMatchObject({ product_id: 3, brand: 'NewBrand' });
    expect(Array.isArray(result.warranties)).toBe(true);
  });

  it('updateProduct maps validation errors with fields', async () => {
    const fake = makeFake();
    fake.onRpc('update_product', () => ({
      ok: false,
      code: 'VALIDATION_ERROR',
      fields: [{ field: 'purchase_date', message: 'Purchase date is invalid' }],
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.updateProduct(3, { purchase_date: '2026-02-30' }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'purchase_date' })]));
  });

  it('listRepairs and createRepair call list_repairs and add_repair', async () => {
    const fake = makeFake();
    fake.onRpc('list_repairs', () => ({
      ok: true,
      items: [{ repair_id: 4, repair_date: '2026-07-01', description: 'Screen', cost: 120.5, service_center: null, created_at: '2026-07-01T09:00:00Z' }],
    }));
    fake.onRpc('add_repair', () => ({ ok: true, repair_id: 8 }));
    const api = createApiClient({ supabase: fake.supabase });

    const repairs = await api.listRepairs(7);
    expect(fake.rpc).toHaveBeenCalledWith('list_repairs', expect.objectContaining({ p_product_id: 7 }));
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toMatchObject({ repair_id: 4, repair_date: '2026-07-01', cost: 120.5 });

    const created = await api.createRepair(7, { repair_date: '2026-07-02', cost: 10 });
    expect(fake.rpc).toHaveBeenCalledWith(
      'add_repair',
      expect.objectContaining({ p_product_id: 7, p: expect.objectContaining({ repair_date: '2026-07-02', cost: 10 }) }),
    );
    expect(created).toMatchObject({ repair_id: 8 });
  });

  it('registerDevice calls register_device and discardOcrDraft calls discard_ocr_draft', async () => {
    const fake = makeFake();
    fake.onRpc('register_device', () => ({ ok: true, device_id: 1 }));
    fake.onRpc('discard_ocr_draft', () => ({ ok: true }));
    const api = createApiClient({ supabase: fake.supabase });

    await api.registerDevice({ push_token: 'ExponentPushToken[abc]', platform: 'ios' });
    expect(fake.rpc).toHaveBeenCalledWith(
      'register_device',
      expect.objectContaining({ p_push_token: 'ExponentPushToken[abc]', p_platform: 'ios' }),
    );

    await api.discardOcrDraft(12);
    expect(fake.rpc).toHaveBeenCalledWith('discard_ocr_draft', expect.objectContaining({ p_draft_id: 12 }));
  });

  it('discardOcrDraft does not delete the draft image', async () => {
    const fake = makeFake();
    fake.onRpc('discard_ocr_draft', () => ({ ok: true }));
    const api = createApiClient({ supabase: fake.supabase });

    await api.discardOcrDraft(12);

    expect(fake.remove).not.toHaveBeenCalled();
  });

  it('createExport invokes export-products with product_ids and format', async () => {
    const fake = makeFake();
    fake.onInvoke('export-products', () => ({
      data: { ok: true, download_url: 'https://signed.test/exports/x.csv', expires_at: '2026-06-16T10:00:00Z' },
      error: null,
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const result = await api.createExport({ product_ids: [1, 2], format: 'csv' });

    expect(fake.invoke).toHaveBeenCalledWith(
      'export-products',
      expect.objectContaining({ body: expect.objectContaining({ product_ids: [1, 2], format: 'csv' }) }),
    );
    expect(result).toMatchObject({ download_url: 'https://signed.test/exports/x.csv', expires_at: '2026-06-16T10:00:00Z' });
  });

  it('createExport maps a domain error from the function body to ApiError', async () => {
    const fake = makeFake();
    fake.onInvoke('export-products', () => ({ data: { ok: false, code: 'EXPORT_EMPTY' }, error: null }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createExport({ product_ids: [], format: 'pdf' }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('EXPORT_EMPTY');
  });
});

describe('E1-08 createApiClient: network and authentication errors', () => {
  it('an exception thrown by rpc becomes NETWORK_ERROR', async () => {
    const fake = makeFake();
    fake.onRpc('list_products', () => new TypeError('Network request failed'));
    const onUnauthenticated = jest.fn();
    const api = createApiClient({ supabase: fake.supabase, onUnauthenticated });

    const err = await catchError(api.listProducts());

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('NETWORK_ERROR');
    expect(onUnauthenticated).not.toHaveBeenCalled();
  });

  it('an exception thrown by functions.invoke becomes NETWORK_ERROR', async () => {
    const fake = makeFake();
    fake.onInvoke('export-products', () => new TypeError('Network request failed'));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createExport({ product_ids: [1], format: 'csv' }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('NETWORK_ERROR');
  });

  it('UNAUTHENTICATED from an RPC calls onUnauthenticated and throws ApiError UNAUTHENTICATED', async () => {
    const fake = makeFake();
    fake.onRpc('get_product', () => ({ ok: false, code: 'UNAUTHENTICATED' }));
    const onUnauthenticated = jest.fn();
    const api = createApiClient({ supabase: fake.supabase, onUnauthenticated });

    const err = await catchError(api.getProduct(1));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('UNAUTHENTICATED');
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it('UNAUTHENTICATED works without onUnauthenticated', async () => {
    const fake = makeFake();
    fake.onRpc('list_products', () => ({ ok: false, code: 'UNAUTHENTICATED' }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.listProducts());

    expect(err.code).toBe('UNAUTHENTICATED');
  });

  it('a 401 from an Edge Function calls onUnauthenticated and throws UNAUTHENTICATED', async () => {
    const fake = makeFake();
    fake.onInvoke('export-products', () => {
      const context = new Response(JSON.stringify({ ok: false, code: 'UNAUTHENTICATED' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
      const error = Object.assign(new Error('Edge Function returned a non-2xx status code'), {
        name: 'FunctionsHttpError',
        context,
        status: 401,
      });
      return { data: null, error };
    });
    const onUnauthenticated = jest.fn();
    const api = createApiClient({ supabase: fake.supabase, onUnauthenticated });

    const err = await catchError(api.createExport({ product_ids: [1], format: 'csv' }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('UNAUTHENTICATED');
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it('{ok:false, code:UNAUTHENTICATED} in an Edge Function body calls onUnauthenticated', async () => {
    const fake = makeFake();
    fake.onInvoke('export-products', () => ({ data: { ok: false, code: 'UNAUTHENTICATED' }, error: null }));
    const onUnauthenticated = jest.fn();
    const api = createApiClient({ supabase: fake.supabase, onUnauthenticated });

    const err = await catchError(api.createExport({ product_ids: [1], format: 'csv' }));

    expect(err.code).toBe('UNAUTHENTICATED');
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });
});

describe('E1-08 createProduct with receipt upload (Flow 1)', () => {
  it('optimizes, uploads to receipts/<userId>/<uuid>.jpg, then calls register_product with receipt_path', async () => {
    const fake = makeFake();
    fake.onRpc('register_product', () => ({ ok: true, product_id: 42 }));
    const api = createApiClient({ supabase: fake.supabase });

    const result = await api.createProduct({ ...productInput, receipt: pickerFile });

    expect(result).toMatchObject({ product_id: 42 });
    expect(optimizeMock).toHaveBeenCalledWith(expect.objectContaining({ uri: pickerFile.uri }));
    expect(readBytesMock).toHaveBeenCalledWith(optimizedFile.uri);

    expect(fake.upload).toHaveBeenCalledTimes(1);
    const [path, , opts] = fake.upload.mock.calls[0];
    expect(path).toMatch(UUID_JPG);
    expect(opts).toEqual(expect.objectContaining({ contentType: 'image/jpeg' }));
    expect(fake.buckets).toContain('receipts');
    expect(fake.buckets).not.toContain('exports');

    const [args] = fake.rpcCalls('register_product');
    expect(args).toEqual(
      expect.objectContaining({
        p: expect.objectContaining({
          brand: 'Acme',
          model: 'X-100',
          purchase_date: '2026-06-01',
          store_name: 'Acme Store',
          commercial_period_months: 36,
          receipt_path: path,
        }),
      }),
    );
    expect(args.p.draft_id == null).toBe(true);
    expect(args.p).not.toHaveProperty('receipt');

    const uploadIdx = fake.events.findIndex((e) => e.startsWith('upload:'));
    const registerIdx = fake.events.indexOf('rpc:register_product');
    expect(uploadIdx).toBeGreaterThanOrEqual(0);
    expect(registerIdx).toBeGreaterThan(uploadIdx);
    expect(fake.remove).not.toHaveBeenCalled();
  });

  it('each upload uses a new uuid', async () => {
    const fake = makeFake();
    fake.onRpc('register_product', () => ({ ok: true, product_id: 1 }));
    const api = createApiClient({ supabase: fake.supabase });

    await api.createProduct({ ...productInput, receipt: pickerFile });
    await api.createProduct({ ...productInput, receipt: pickerFile });

    const paths = fake.upload.mock.calls.map((c) => c[0]);
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
  });

  it('accepts a PNG under 2 MB', async () => {
    const fake = makeFake();
    fake.onRpc('register_product', () => ({ ok: true, product_id: 3 }));
    optimizeMock.mockImplementation(async () => ({ uri: 'file:///cache/opt.png', name: 'opt.png', type: 'image/png' }));
    readBytesMock.mockImplementation(async () => bytes(PNG_SIG, 1024 * 1024));
    const api = createApiClient({ supabase: fake.supabase });

    await expect(api.createProduct({ ...productInput, receipt: pickerFile })).resolves.toMatchObject({ product_id: 3 });
    expect(fake.upload).toHaveBeenCalledTimes(1);
  });

  it('rejects a file over 2 MB after optimization with VALIDATION_ERROR on receipt, without upload', async () => {
    const fake = makeFake();
    readBytesMock.mockImplementation(async () => bytes(JPEG_SIG, TWO_MB + 1));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createProduct({ ...productInput, receipt: pickerFile }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'receipt' })]));
    expect(optimizeMock).toHaveBeenCalled();
    expect(fake.upload).not.toHaveBeenCalled();
    expect(fake.rpcCalls('register_product')).toHaveLength(0);
  });

  it('rejects a non JPEG/PNG file with VALIDATION_ERROR on receipt, without upload', async () => {
    const fake = makeFake();
    optimizeMock.mockImplementation(async () => ({ uri: 'file:///cache/opt.gif', name: 'opt.gif', type: 'image/gif' }));
    readBytesMock.mockImplementation(async () => bytes(GIF_SIG, 2048));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createProduct({ ...productInput, receipt: pickerFile }));

    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'receipt' })]));
    expect(fake.upload).not.toHaveBeenCalled();
    expect(fake.rpcCalls('register_product')).toHaveLength(0);
  });

  it('upload error gives UPLOAD_FAILED, logs FLOW_1 and does not register', async () => {
    const fake = makeFake();
    fake.failUpload({ data: null, error: { name: 'StorageApiError', message: 'Internal error', statusCode: '500' } });
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createProduct({ ...productInput, receipt: pickerFile }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('UPLOAD_FAILED');
    expect(fake.rpcCalls('register_product')).toHaveLength(0);
    expect(fake.rpc).toHaveBeenCalledWith(
      'log_error',
      expect.objectContaining({ p_flow: 'FLOW_1', p_error_code: 'UPLOAD_FAILED' }),
    );
  });

  it('upload exception also gives UPLOAD_FAILED', async () => {
    const fake = makeFake();
    fake.failUpload(new TypeError('Network request failed'));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createProduct({ ...productInput, receipt: pickerFile }));

    expect(err.code).toBe('UPLOAD_FAILED');
    expect(fake.rpcCalls('register_product')).toHaveLength(0);
  });

  it('register_product domain error removes the uploaded file and rethrows the RPC error', async () => {
    const fake = makeFake();
    fake.onRpc('register_product', () => ({
      ok: false,
      code: 'VALIDATION_ERROR',
      fields: [{ field: 'purchase_date', message: 'Purchase date cannot be in the future' }],
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createProduct({ ...productInput, purchase_date: '2026-12-31', receipt: pickerFile }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('VALIDATION_ERROR');
    expect(err.fields).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'purchase_date' })]));
    const uploadedPath = fake.upload.mock.calls[0][0];
    expect(fake.remove).toHaveBeenCalledWith([uploadedPath]);
    expect(fake.buckets.every((b) => b === 'receipts')).toBe(true);
  });

  it('register_product TRANSACTION_FAILED removes the uploaded file and rethrows', async () => {
    const fake = makeFake();
    fake.onRpc('register_product', () => ({ ok: false, code: 'TRANSACTION_FAILED' }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createProduct({ ...productInput, receipt: pickerFile }));

    expect(err.code).toBe('TRANSACTION_FAILED');
    expect(fake.remove).toHaveBeenCalledWith([fake.upload.mock.calls[0][0]]);
  });

  it('with draft_id: no optimization, no upload, register_product gets draft_id without receipt_path', async () => {
    const fake = makeFake();
    fake.onRpc('register_product', () => ({ ok: true, product_id: 77 }));
    const api = createApiClient({ supabase: fake.supabase });

    const result = await api.createProduct({ ...productInput, draft_id: 15 });

    expect(result).toMatchObject({ product_id: 77 });
    expect(fake.upload).not.toHaveBeenCalled();
    expect(optimizeMock).not.toHaveBeenCalled();
    const [args] = fake.rpcCalls('register_product');
    expect(args).toEqual(expect.objectContaining({ p: expect.objectContaining({ draft_id: 15, brand: 'Acme' }) }));
    expect(args.p.receipt_path == null).toBe(true);
  });

  it('with draft_id: registration error does not delete any file', async () => {
    const fake = makeFake();
    fake.onRpc('register_product', () => ({ ok: false, code: 'TRANSACTION_FAILED' }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createProduct({ ...productInput, draft_id: 15 }));

    expect(err.code).toBe('TRANSACTION_FAILED');
    expect(fake.remove).not.toHaveBeenCalled();
    expect(fake.upload).not.toHaveBeenCalled();
  });

  it('without a session: UNAUTHENTICATED, onUnauthenticated, no upload', async () => {
    const fake = makeFake();
    fake.signOutSession();
    fake.onRpc('register_product', () => ({ ok: false, code: 'UNAUTHENTICATED' }));
    const onUnauthenticated = jest.fn();
    const api = createApiClient({ supabase: fake.supabase, onUnauthenticated });

    const err = await catchError(api.createProduct({ ...productInput, receipt: pickerFile }));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('UNAUTHENTICATED');
    expect(onUnauthenticated).toHaveBeenCalled();
    expect(fake.upload).not.toHaveBeenCalled();
  });
});

describe('E1-08 deleteProduct (Flow 8)', () => {
  it('calls delete_product, then removes the receipt file', async () => {
    const fake = makeFake();
    const receiptPath = `${USER_ID}/abc.jpg`;
    fake.onRpc('delete_product', () => ({ ok: true, receipt_path: receiptPath }));
    const api = createApiClient({ supabase: fake.supabase });

    await expect(api.deleteProduct(4)).resolves.toBeUndefined();

    expect(fake.rpc).toHaveBeenCalledWith('delete_product', expect.objectContaining({ p_product_id: 4 }));
    expect(fake.from).toHaveBeenCalledWith('receipts');
    expect(fake.remove).toHaveBeenCalledWith([receiptPath]);
    expect(fake.events.indexOf(`remove:${receiptPath}`)).toBeGreaterThan(fake.events.indexOf('rpc:delete_product'));
    expect(fake.rpcCalls('log_error')).toHaveLength(0);
  });

  it('remove error is logged as RECEIPT_DELETE_FAILED (FLOW_8) and delete still succeeds', async () => {
    const fake = makeFake();
    fake.onRpc('delete_product', () => ({ ok: true, receipt_path: `${USER_ID}/abc.jpg` }));
    fake.failRemove({ data: null, error: { name: 'StorageApiError', message: 'boom', statusCode: '500' } });
    const api = createApiClient({ supabase: fake.supabase });

    await expect(api.deleteProduct(4)).resolves.toBeUndefined();

    expect(fake.rpc).toHaveBeenCalledWith(
      'log_error',
      expect.objectContaining({ p_flow: 'FLOW_8', p_error_code: 'RECEIPT_DELETE_FAILED' }),
    );
  });

  it('remove exception is logged and delete still succeeds', async () => {
    const fake = makeFake();
    fake.onRpc('delete_product', () => ({ ok: true, receipt_path: `${USER_ID}/abc.jpg` }));
    fake.failRemove(new TypeError('Network request failed'));
    const api = createApiClient({ supabase: fake.supabase });

    await expect(api.deleteProduct(4)).resolves.toBeUndefined();

    expect(fake.rpc).toHaveBeenCalledWith(
      'log_error',
      expect.objectContaining({ p_flow: 'FLOW_8', p_error_code: 'RECEIPT_DELETE_FAILED' }),
    );
  });

  it('PRODUCT_NOT_FOUND is thrown and no file is removed', async () => {
    const fake = makeFake();
    fake.onRpc('delete_product', () => ({ ok: false, code: 'PRODUCT_NOT_FOUND' }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.deleteProduct(404));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('PRODUCT_NOT_FOUND');
    expect(fake.remove).not.toHaveBeenCalled();
  });
});

describe('E1-08 createOcrDraft (Flow 2)', () => {
  it('optimizes, uploads, invokes ocr-receipt with {path} and signs raw_image_url for 900 s', async () => {
    const fake = makeFake();
    fake.onInvoke('ocr-receipt', (body) => ({
      data: {
        ok: true,
        draft_id: 9,
        raw_image_path: body.path,
        extracted_data: { brand: 'Acme', purchase_date: '2026-06-01' },
      },
      error: null,
    }));
    const api = createApiClient({ supabase: fake.supabase });

    const draft = await api.createOcrDraft(pickerFile);

    expect(optimizeMock).toHaveBeenCalledWith(expect.objectContaining({ uri: pickerFile.uri }));
    expect(fake.upload).toHaveBeenCalledTimes(1);
    const [path, , opts] = fake.upload.mock.calls[0];
    expect(path).toMatch(UUID_JPG);
    expect(opts).toEqual(expect.objectContaining({ contentType: 'image/jpeg' }));
    expect(fake.invoke).toHaveBeenCalledWith('ocr-receipt', expect.objectContaining({ body: expect.objectContaining({ path }) }));
    expect(fake.events.findIndex((e) => e.startsWith('upload:'))).toBeLessThan(fake.events.indexOf('invoke:ocr-receipt'));
    expect(fake.createSignedUrl).toHaveBeenCalledWith(path, 900);
    expect(draft).toMatchObject({
      draft_id: 9,
      raw_image_url: `https://signed.test/receipts/${path}?ttl=900`,
      extracted_data: { brand: 'Acme', purchase_date: '2026-06-01' },
    });
  });

  it('a file over 2 MB gives IMAGE_INVALID without upload or OCR call', async () => {
    const fake = makeFake();
    readBytesMock.mockImplementation(async () => bytes(JPEG_SIG, TWO_MB + 1));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createOcrDraft(pickerFile));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('IMAGE_INVALID');
    expect(fake.upload).not.toHaveBeenCalled();
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('a non JPEG/PNG file gives IMAGE_INVALID without upload', async () => {
    const fake = makeFake();
    optimizeMock.mockImplementation(async () => ({ uri: 'file:///cache/opt.gif', name: 'opt.gif', type: 'image/gif' }));
    readBytesMock.mockImplementation(async () => bytes(GIF_SIG, 1024));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createOcrDraft(pickerFile));

    expect(err.code).toBe('IMAGE_INVALID');
    expect(fake.upload).not.toHaveBeenCalled();
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it('upload error gives UPLOAD_FAILED without calling ocr-receipt', async () => {
    const fake = makeFake();
    fake.failUpload({ data: null, error: { name: 'StorageApiError', message: 'Internal error', statusCode: '500' } });
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createOcrDraft(pickerFile));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe('UPLOAD_FAILED');
    expect(fake.invoke).not.toHaveBeenCalled();
  });

  it.each(['OCR_FAILED', 'OCR_UNREADABLE'])('%s from ocr-receipt is thrown as ApiError', async (code) => {
    const fake = makeFake();
    fake.onInvoke('ocr-receipt', () => ({ data: { ok: false, code }, error: null }));
    const api = createApiClient({ supabase: fake.supabase });

    const err = await catchError(api.createOcrDraft(pickerFile));

    expect(err).toBeInstanceOf(ApiError);
    expect(err.code).toBe(code);
  });

  it('401 from ocr-receipt calls onUnauthenticated and throws UNAUTHENTICATED', async () => {
    const fake = makeFake();
    fake.onInvoke('ocr-receipt', () => {
      const context = new Response(JSON.stringify({ ok: false, code: 'UNAUTHENTICATED' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
      const error = Object.assign(new Error('Edge Function returned a non-2xx status code'), {
        name: 'FunctionsHttpError',
        context,
        status: 401,
      });
      return { data: null, error };
    });
    const onUnauthenticated = jest.fn();
    const api = createApiClient({ supabase: fake.supabase, onUnauthenticated });

    const err = await catchError(api.createOcrDraft(pickerFile));

    expect(err.code).toBe('UNAUTHENTICATED');
    expect(onUnauthenticated).toHaveBeenCalledTimes(1);
  });

  it('without a session: UNAUTHENTICATED, onUnauthenticated, no upload', async () => {
    const fake = makeFake();
    fake.signOutSession();
    const onUnauthenticated = jest.fn();
    const api = createApiClient({ supabase: fake.supabase, onUnauthenticated });

    const err = await catchError(api.createOcrDraft(pickerFile));

    expect(err.code).toBe('UNAUTHENTICATED');
    expect(onUnauthenticated).toHaveBeenCalled();
    expect(fake.upload).not.toHaveBeenCalled();
    expect(fake.invoke).not.toHaveBeenCalled();
  });
});
