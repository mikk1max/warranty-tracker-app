import { createClient } from '@supabase/supabase-js';
import { handle } from './handler.ts';
import { SupabaseFileStore, SupabaseRpc } from '../_shared/adapters/supabase.ts';
import type { SupabaseLike } from '../_shared/adapters/supabase.ts';
import type { Deps } from '../_shared/ports.ts';

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(h: (req: Request) => Promise<Response>): void;
};

const service = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
) as unknown as SupabaseLike;

const unused = () => {
  throw new Error('not available in purge-exports');
};

const deps: Deps = {
  rpc: new SupabaseRpc(service),
  files: new SupabaseFileStore(service),
  ocr: { recognize: unused } as unknown as Deps['ocr'],
  push: { send: unused } as unknown as Deps['push'],
  clock: { now: () => new Date(), today: () => new Date().toISOString().slice(0, 10) },
  userId: null,
  cronSecret: Deno.env.get('CRON_SECRET'),
};

Deno.serve((req) => handle(req, deps));
