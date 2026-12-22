import { createClient } from '@supabase/supabase-js';
import { handle } from './handler.ts';
import { SupabaseRpc } from '../_shared/adapters/supabase.ts';
import type { SupabaseLike } from '../_shared/adapters/supabase.ts';
import { ConsolePush } from '../_shared/adapters/dev.ts';
import type { Deps } from '../_shared/ports.ts';

declare const Deno: {
  env: { get(name: string): string | undefined };
  serve(h: (req: Request) => Promise<Response>): void;
};

const client = createClient(
  Deno.env.get('SUPABASE_URL')!,
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!,
) as unknown as SupabaseLike;

const unused = () => {
  throw new Error('not available in send-reminders');
};

const deps: Deps = {
  rpc: new SupabaseRpc(client),
  files: { download: unused, upload: unused, remove: unused, list: unused, signedUrl: unused } as unknown as Deps['files'],
  ocr: { recognize: unused } as unknown as Deps['ocr'],
  push: new ConsolePush(),
  clock: { now: () => new Date(), today: () => new Date().toISOString().slice(0, 10) },
  userId: null,
  cronSecret: Deno.env.get('CRON_SECRET'),
};

Deno.serve((req) => handle(req, deps));
