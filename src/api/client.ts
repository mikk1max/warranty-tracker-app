import { optimizeReceipt } from '../receipts/optimize';
import { readFileBytes } from '../receipts/readBytes';
import type { SupabaseLike } from './supabaseLike';
import { ApiClient, ApiError, FileInput, ProductDetails, ProductListItem, WarrantyState } from './types';

export type CreateApiClientOptions = {
  supabase: SupabaseLike;
  onUnauthenticated?: () => void;
};

const MAX_BYTES = 2 * 1024 * 1024;
const SIGNED_URL_TTL = 900;

function detectMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length >= 8 && png.every((b, i) => bytes[i] === b)) return 'image/png';
  return null;
}

function uuid(): string {
  const c = (globalThis as any).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = Math.floor(Math.random() * 16);
    return (ch === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function toState(badge: unknown): WarrantyState {
  const v = typeof badge === 'string' ? badge.toLowerCase().replace(/\s+/g, '_') : '';
  return v === 'expiring_soon' || v === 'expired' ? v : 'active';
}

export function createApiClient({ supabase, onUnauthenticated }: CreateApiClientOptions): ApiClient {
  function unauthenticated(): ApiError {
    onUnauthenticated?.();
    return new ApiError('UNAUTHENTICATED', 'Authentication required');
  }

  function domainError(body: any): ApiError {
    const code = typeof body?.code === 'string' ? body.code : 'INTERNAL_ERROR';
    if (code === 'UNAUTHENTICATED') return unauthenticated();
    const fields = Array.isArray(body?.fields) ? body.fields : undefined;
    return new ApiError(code, typeof body?.message === 'string' ? body.message : code, fields);
  }

  async function rpc<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    let res: { data: any; error: any; status?: number };
    try {
      res = await supabase.rpc(name, args);
    } catch {
      throw new ApiError('NETWORK_ERROR', 'Network request failed');
    }
    if (res.error) {
      const msg = String(res.error.message ?? '');
      const noCode = !res.error.code;
      if (res.status === 0 || (noCode && /^(TypeError|FetchError)/.test(msg))) {
        throw new ApiError('NETWORK_ERROR', 'Network request failed');
      }
      if (res.status === 401 || res.error.status === 401 || res.error.code === 'PGRST301') throw unauthenticated();
      throw new ApiError('INTERNAL_ERROR', String(res.error.message ?? 'Request failed'));
    }
    if (res.data?.ok === false) throw domainError(res.data);
    return res.data as T;
  }

  async function invoke<T = any>(name: string, body: unknown): Promise<T> {
    let res: { data: any; error: any };
    try {
      res = await supabase.functions.invoke(name, { body });
    } catch {
      throw new ApiError('NETWORK_ERROR', 'Network request failed');
    }
    if (res.error) {
      const ctx = res.error.context;
      const status = ctx?.status ?? res.error.status;
      if (status === 401) throw unauthenticated();
      let payload: any = null;
      try {
        payload = await ctx?.json?.();
      } catch {
        payload = null;
      }
      if (payload && typeof payload.code === 'string') throw domainError(payload);
      if (res.error.name === 'FunctionsFetchError') throw new ApiError('NETWORK_ERROR', 'Network request failed');
      throw new ApiError('INTERNAL_ERROR', String(res.error.message ?? 'Request failed'));
    }
    if (res.data?.ok === false) throw domainError(res.data);
    return res.data as T;
  }

  async function logError(flow: string, code: string, message: string): Promise<void> {
    try {
      await supabase.rpc('log_error', { p_flow: flow, p_error_code: code, p_message: message });
    } catch {
      // best effort
    }
  }

  async function currentUserId(): Promise<string> {
    let id: string | undefined;
    try {
      const { data } = await supabase.auth.getSession();
      id = data?.session?.user?.id;
    } catch {
      throw new ApiError('NETWORK_ERROR', 'Network request failed');
    }
    if (!id) throw unauthenticated();
    return id;
  }

  async function signedUrl(path: string): Promise<string | null> {
    try {
      const { data, error } = await supabase.storage.from('receipts').createSignedUrl(path, SIGNED_URL_TTL);
      return error ? null : (data?.signedUrl ?? null);
    } catch {
      return null;
    }
  }

  async function prepareImage(
    file: FileInput,
    invalid: (message: string) => ApiError,
  ): Promise<{ bytes: ArrayBuffer }> {
    const optimized = await optimizeReceipt(file);
    const bytes = await readFileBytes(optimized.uri);
    if (bytes.byteLength > MAX_BYTES) throw invalid('Image must be at most 2 MB');
    if (!detectMime(new Uint8Array(bytes, 0, Math.min(8, bytes.byteLength)))) {
      throw invalid('Image must be JPEG or PNG');
    }
    return { bytes };
  }

  async function upload(flow: string, userId: string, bytes: ArrayBuffer): Promise<string> {
    const path = `${userId}/${uuid()}.jpg`;
    let failure: string | null = null;
    try {
      const { error } = await supabase.storage.from('receipts').upload(path, bytes, { contentType: 'image/jpeg' });
      if (error) failure = String(error.message ?? 'Upload failed');
    } catch (e) {
      failure = e instanceof Error ? e.message : 'Upload failed';
    }
    if (failure !== null) {
      await logError(flow, 'UPLOAD_FAILED', failure);
      throw new ApiError('UPLOAD_FAILED', 'Receipt upload failed');
    }
    return path;
  }

  async function removeFile(path: string): Promise<string | null> {
    try {
      const { error } = await supabase.storage.from('receipts').remove([path]);
      return error ? String(error.message ?? 'Remove failed') : null;
    } catch (e) {
      return e instanceof Error ? e.message : 'Remove failed';
    }
  }

  const receiptInvalid = (message: string) =>
    new ApiError('VALIDATION_ERROR', 'Validation failed', [{ field: 'receipt', message }]);
  const imageInvalid = (message: string) => new ApiError('IMAGE_INVALID', message);

  return {
    async listProducts(params) {
      const res = await rpc('list_products', {
        p_state: params?.state ?? 'all',
        p_q: params?.q ?? null,
        p_sort: params?.sort ?? 'nearest_expiry',
      });
      return (res.items ?? []).map(
        (item: any): ProductListItem => ({
          ...item,
          state: item.state ?? toState(item.badge),
          badge: toState(item.badge ?? item.state),
          nearest_expiry_date: item.nearest_expiry_date ?? item.expiry_date ?? null,
          days_remaining: item.days_remaining ?? item.remaining_days ?? null,
          expiry_date: item.expiry_date ?? item.nearest_expiry_date ?? null,
          remaining_days: item.remaining_days ?? item.days_remaining ?? null,
        }),
      );
    },

    async getProduct(id) {
      const res = await rpc('get_product', { p_product_id: id });
      const { receipt_path, ...rest } = res.product;
      return {
        ...rest,
        receipt_url: receipt_path ? await signedUrl(receipt_path) : null,
        warranties: rest.warranties ?? [],
        last_service_date: rest.last_service_date ?? null,
      } as ProductDetails;
    },

    async createProduct(input) {
      const { receipt, draft_id, ...fields } = input;
      let uploaded: string | null = null;
      if (receipt && draft_id == null) {
        const userId = await currentUserId();
        const { bytes } = await prepareImage(receipt, receiptInvalid);
        uploaded = await upload('FLOW_1', userId, bytes);
      }
      const p: Record<string, unknown> = { ...fields };
      if (uploaded) p.receipt_path = uploaded;
      if (draft_id != null) p.draft_id = draft_id;
      try {
        const res = await rpc('register_product', { p });
        return { product_id: res.product_id };
      } catch (e) {
        if (uploaded) await removeFile(uploaded);
        throw e;
      }
    },

    async updateProduct(id, patch) {
      const res = await rpc('update_product', { p_product_id: id, p: patch });
      const { receipt_path, ...rest } = res.product;
      return {
        product: {
          ...rest,
          receipt_url: receipt_path ? await signedUrl(receipt_path) : null,
          warranties: rest.warranties ?? [],
          last_service_date: rest.last_service_date ?? null,
        } as ProductDetails,
        warranties: res.warranties ?? [],
      };
    },

    async deleteProduct(id) {
      const res = await rpc('delete_product', { p_product_id: id });
      if (res.receipt_path) {
        const failure = await removeFile(res.receipt_path);
        if (failure !== null) await logError('FLOW_8', 'RECEIPT_DELETE_FAILED', failure);
      }
    },

    async listRepairs(productId) {
      const res = await rpc('list_repairs', { p_product_id: productId });
      return res.items ?? [];
    },

    async createRepair(productId, input) {
      const res = await rpc('add_repair', { p_product_id: productId, p: input });
      return { repair_id: res.repair_id };
    },

    async registerDevice(input) {
      await rpc('register_device', { p_push_token: input.push_token, p_platform: input.platform });
    },

    async createOcrDraft(image) {
      const userId = await currentUserId();
      const { bytes } = await prepareImage(image, imageInvalid);
      const path = await upload('FLOW_2', userId, bytes);
      const res = await invoke('ocr-receipt', { path });
      const rawPath: string = res.raw_image_path ?? path;
      return {
        draft_id: res.draft_id,
        raw_image_url: (await signedUrl(rawPath)) ?? '',
        extracted_data: res.extracted_data ?? {},
      };
    },

    async discardOcrDraft(draftId) {
      await rpc('discard_ocr_draft', { p_draft_id: draftId });
    },

    async createExport(input) {
      const res = await invoke('export-products', { product_ids: input.product_ids, format: input.format });
      return { download_url: res.download_url, expires_at: res.expires_at };
    },
  };
}
