import type { FileStore, Rpc } from '../ports.ts';

type StorageError = { message: string } | null;
type Bucket = {
  download(path: string): Promise<{ data: Blob | null; error: StorageError }>;
  upload(path: string, data: Uint8Array, opts: { contentType: string; upsert?: boolean }): Promise<{ error: StorageError }>;
  remove(paths: string[]): Promise<{ error: StorageError }>;
  list(
    prefix: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<{ data: { name: string; created_at?: string | null; id?: string | null }[] | null; error: StorageError }>;
  createSignedUrl(path: string, ttl: number): Promise<{ data: { signedUrl: string } | null; error: StorageError }>;
};
export type SupabaseLike = {
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<{ data: any; error: { message: string } | null }>;
  storage: { from(bucket: string): Bucket };
};

export class SupabaseRpc implements Rpc {
  constructor(private client: SupabaseLike) {}
  async call<T = any>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.client.rpc(name, args);
    if (error) throw new Error(error.message);
    return data as T;
  }
}

const PAGE = 100;

export class SupabaseFileStore implements FileStore {
  constructor(private client: SupabaseLike) {}

  async download(bucket: string, path: string) {
    const { data, error } = await this.client.storage.from(bucket).download(path);
    if (error || !data) return null;
    return { data: new Uint8Array(await data.arrayBuffer()), contentType: data.type };
  }

  async upload(bucket: string, path: string, data: Uint8Array, contentType: string) {
    const { error } = await this.client.storage.from(bucket).upload(path, data, { contentType });
    if (error) throw new Error(error.message);
  }

  async remove(bucket: string, paths: string[]) {
    const { error } = await this.client.storage.from(bucket).remove(paths);
    if (error) throw new Error(error.message);
  }

  async list(bucket: string, prefix: string) {
    const out: { path: string; createdAt: string }[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (let offset = 0; ; offset += PAGE) {
        const { data, error } = await this.client.storage.from(bucket).list(dir, { limit: PAGE, offset });
        if (error) throw new Error(error.message);
        for (const o of data ?? []) {
          const full = dir ? `${dir}/${o.name}` : o.name;
          if (o.id) out.push({ path: full, createdAt: o.created_at ?? new Date(0).toISOString() });
          else await walk(full);
        }
        if (!data || data.length < PAGE) break;
      }
    };
    await walk(prefix.replace(/\/+$/, ''));
    return out;
  }

  async signedUrl(bucket: string, path: string, ttlSeconds: number) {
    const { data, error } = await this.client.storage.from(bucket).createSignedUrl(path, ttlSeconds);
    if (error || !data) throw new Error(error?.message ?? 'signed url failed');
    return data.signedUrl;
  }
}
