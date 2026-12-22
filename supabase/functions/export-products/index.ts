import { createClient } from '@supabase/supabase-js';
import { handle } from './handler.ts';
import { SupabaseFileStore, SupabaseRpc } from '../_shared/adapters/supabase.ts';
import type { SupabaseLike } from '../_shared/adapters/supabase.ts';
import type { Deps } from '../_shared/ports.ts';

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(h: (req: Request) => Promise<Response>): void;
  readFile(path: URL): Promise<Uint8Array>;
};

const url = Deno.env.get('SUPABASE_URL')!;
const anonKey = Deno.env.get('SUPABASE_ANON_KEY')!;
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const pdfFont = await Deno.readFile(
  new URL(import.meta.resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf')),
);
const unused = () => {
  throw new Error('not available in export-products');
};

Deno.serve(async (req) => {
  const auth = req.headers.get('Authorization') ?? '';
  const client = createClient(url, anonKey, { global: { headers: { Authorization: auth } } });
  const service = createClient(url, serviceKey);
  const { data } = await client.auth.getUser(auth.replace(/^Bearer\s+/i, ''));
  const deps: Deps = {
    rpc: new SupabaseRpc(client as unknown as SupabaseLike),
    files: new SupabaseFileStore(service as unknown as SupabaseLike),
    ocr: { recognize: unused } as unknown as Deps['ocr'],
    push: { send: unused } as unknown as Deps['push'],
    clock: { now: () => new Date(), today: () => new Date().toISOString().slice(0, 10) },
    pdfFont,
    userId: data?.user?.id ?? null,
  };
  return handle(req, deps);
});
