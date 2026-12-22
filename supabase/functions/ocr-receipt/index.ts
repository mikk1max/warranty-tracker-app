import { createClient } from '@supabase/supabase-js';
import { handle } from './handler.ts';
import { SupabaseRpc } from '../_shared/adapters/supabase.ts';
import type { SupabaseLike } from '../_shared/adapters/supabase.ts';
import { DevOcr } from '../_shared/adapters/dev.ts';
import type { Deps } from '../_shared/ports.ts';

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(h: (req: Request) => Promise<Response>): void;
};

const url = Deno.env.get('SUPABASE_URL')!;
const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
const unused = () => {
  throw new Error('not available in ocr-receipt');
};

Deno.serve(async (req) => {
  const auth = req.headers.get('Authorization') ?? '';
  const client = createClient(url, anonKey, { global: { headers: { Authorization: auth } } });
  const { data } = await client.auth.getUser(auth.replace(/^Bearer\s+/i, ''));
  const deps: Deps = {
    rpc: new SupabaseRpc(client as unknown as SupabaseLike),
    files: {
      async download(bucket: string, path: string) {
        const { data: blob, error } = await client.storage.from(bucket).download(path);
        if (error) {
          if (/not.?found|404/i.test(error.message ?? '')) return null;
          throw error;
        }
        return { data: new Uint8Array(await blob.arrayBuffer()), contentType: blob.type };
      },
      async remove(bucket: string, paths: string[]) {
        const { error } = await client.storage.from(bucket).remove(paths);
        if (error) throw error;
      },
      upload: unused,
      list: unused,
      signedUrl: unused,
    } as Deps['files'],
    ocr: new DevOcr(),
    push: { send: unused } as unknown as Deps['push'],
    clock: { now: () => new Date(), today: () => new Date().toISOString().slice(0, 10) },
    userId: data?.user?.id ?? null,
  };
  return handle(req, deps);
});
