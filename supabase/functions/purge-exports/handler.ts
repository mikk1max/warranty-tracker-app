import type { Deps } from '../_shared/ports.ts';
import { hasValidCronSecret, json } from '../_shared/http.ts';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CHUNK = 100;

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const pgTextArray = (items: string[]) =>
  `{${items.map((s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(',')}}`;

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (!hasValidCronSecret(req, deps.cronSecret)) return json({ ok: false, code: 'UNAUTHORIZED' }, 401);

  const logError = async (message: string) => {
    try {
      await deps.rpc.call('log_error', {
        p_flow: 'FLOW_6',
        p_error_code: 'STORAGE_ERROR',
        p_message: `purge-exports: ${message}`,
        p_context: null,
      });
    } catch {
      // logging must not stop the run
    }
  };

  const cutoff = deps.clock.now().getTime() - MAX_AGE_MS;
  const listOld = async (bucket: string): Promise<string[]> => {
    try {
      const objs = await deps.files.list(bucket, '');
      return objs.filter((o) => new Date(o.createdAt).getTime() < cutoff).map((o) => o.path);
    } catch (e) {
      await logError(`list ${bucket}: ${msg(e)}`);
      return [];
    }
  };
  const removeAll = async (bucket: string, paths: string[]): Promise<number> => {
    let removed = 0;
    for (let i = 0; i < paths.length; i += CHUNK) {
      const chunk = paths.slice(i, i + CHUNK);
      try {
        await deps.files.remove(bucket, chunk);
        removed += chunk.length;
      } catch (e) {
        await logError(`remove ${bucket}: ${msg(e)}`);
      }
    }
    return removed;
  };

  const exportsRemoved = await removeAll('exports', await listOld('exports'));

  const oldReceipts = await listOld('receipts');
  let orphans: string[] = [];
  if (oldReceipts.length > 0) {
    try {
      orphans = (await deps.rpc.call<string[] | null>('unreferenced_receipt_paths', { p_paths: pgTextArray(oldReceipts) })) ?? [];
    } catch (e) {
      await logError(`unreferenced_receipt_paths: ${msg(e)}`);
    }
  }
  const receiptsRemoved = await removeAll('receipts', orphans);

  return json({ ok: true, exports_removed: exportsRemoved, receipts_removed: receiptsRemoved });
}
