type Result<T> = Promise<{ data: T; error: any }>;

export interface SupabaseLike {
  rpc(name: string, args?: Record<string, unknown>): PromiseLike<{ data: any; error: any; status?: number }>;
  functions: {
    invoke(name: string, options?: { body?: unknown }): Promise<{ data: any; error: any }>;
  };
  storage: {
    from(bucket: string): {
      upload(path: string, body: ArrayBuffer, options?: { contentType?: string; upsert?: boolean }): Result<any>;
      createSignedUrl(path: string, expiresIn: number): Result<{ signedUrl: string } | null>;
      remove(paths: string[]): Result<any>;
    };
  };
  auth: {
    getSession(): Promise<{ data: { session: { user: { id: string } } | null }; error: any }>;
    [key: string]: any;
  };
}
