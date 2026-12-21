import { ApiClient, ApiError, FileInput } from './types';

export type CreateApiClientOptions = {
  baseUrl: string;
  getToken: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  onUnauthenticated?: () => void;
};

function toFormData(fields: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (key === 'receipt' || key === 'image') {
      form.append(key, value as unknown as Blob);
    } else {
      form.append(key, String(value));
    }
  }
  return form;
}

export function createApiClient(options: CreateApiClientOptions): ApiClient {
  const doFetch = options.fetchImpl ?? fetch;

  async function request<T>(
    method: string,
    path: string,
    opts: { query?: Record<string, string | undefined>; json?: unknown; form?: FormData } = {},
  ): Promise<T> {
    const params = Object.entries(opts.query ?? {}).filter(([, v]) => v !== undefined && v !== '');
    const qs = params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v as string)}`).join('&');
    const url = `${options.baseUrl}${path}${qs ? `?${qs}` : ''}`;
    const headers: Record<string, string> = {};
    const token = await options.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.json);
    } else if (opts.form) {
      body = opts.form;
    }

    let res: Response;
    try {
      res = await doFetch(url, { method, headers, body });
    } catch {
      throw new ApiError('NETWORK_ERROR', 'Network request failed');
    }

    if (res.status === 401) {
      options.onUnauthenticated?.();
      throw new ApiError('UNAUTHENTICATED', 'Authentication required');
    }

    if (!res.ok) {
      let payload: any = null;
      try {
        payload = await res.json();
      } catch {
        payload = null;
      }
      throw new ApiError(
        typeof payload?.code === 'string' ? payload.code : 'INTERNAL_ERROR',
        typeof payload?.message === 'string' ? payload.message : `Request failed (${res.status})`,
        Array.isArray(payload?.fields) ? payload.fields : undefined,
      );
    }

    if (res.status === 204) return undefined as T;
    try {
      return (await res.json()) as T;
    } catch {
      return undefined as T;
    }
  }

  return {
    listProducts: (params) =>
      request('GET', '/products', { query: { state: params?.state, q: params?.q, sort: params?.sort } }),
    getProduct: (id) => request('GET', `/products/${id}`),
    createProduct: (input) => request('POST', '/products', { form: toFormData(input) }),
    updateProduct: (id, patch) => request('PATCH', `/products/${id}`, { json: patch }),
    deleteProduct: (id) => request('DELETE', `/products/${id}`),
    listRepairs: (productId) => request('GET', `/products/${productId}/repairs`),
    createRepair: (productId, input) => request('POST', `/products/${productId}/repairs`, { json: input }),
    registerDevice: (input) => request('POST', '/devices', { json: input }),
    createOcrDraft: (image: FileInput) => request('POST', '/ocr-drafts', { form: toFormData({ image }) }),
    discardOcrDraft: (draftId) => request('POST', `/ocr-drafts/${draftId}/discard`),
    createExport: (input) => request('POST', '/exports', { json: input }),
  };
}
