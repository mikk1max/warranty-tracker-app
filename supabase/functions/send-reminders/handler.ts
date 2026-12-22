import type { Deps, PushMessage, PushResult } from '../_shared/ports.ts';
import { hasValidCronSecret, json } from '../_shared/http.ts';

type Reminder = {
  log_id: number;
  product_id: number;
  brand: string;
  model: string;
  warranty_type: string;
  days_remaining: number;
  tokens: string[];
};

export async function handle(req: Request, deps: Deps): Promise<Response> {
  if (!hasValidCronSecret(req, deps.cronSecret)) return json({ ok: false, code: 'UNAUTHORIZED' }, 401);

  try {
    const now = deps.clock.now().toISOString();
    const due = (await deps.rpc.call<Reminder[]>('claim_due_reminders', { p_now: now })) ?? [];
    let sent = 0;
    let failed = 0;

    for (const r of due) {
      if (await attempt(r, deps, now)) sent++;
      else failed++;
    }
    return json({ ok: true, processed: due.length, sent, failed });
  } catch (e) {
    return json({ ok: false, code: 'INTERNAL_ERROR', message: e instanceof Error ? e.message : String(e) }, 500);
  }
}

async function attempt(r: Reminder, deps: Deps, now: string): Promise<boolean> {
  const record = (ok: boolean, error: string | null) =>
    deps.rpc.call('record_push_result', { p_log_id: r.log_id, p_ok: ok, p_error: error, p_now: now });

  const tokens = r.tokens ?? [];
  if (tokens.length === 0) {
    await record(false, 'NO_DEVICE');
    return false;
  }

  const messages: PushMessage[] = tokens.map((token) => ({
    token,
    title: 'Warranty expiring',
    body: `${r.brand} ${r.model}: ${r.warranty_type} warranty expires in ${r.days_remaining} days`,
    data: { product_id: r.product_id },
  }));

  let results: PushResult[];
  try {
    results = await deps.push.send(messages);
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    results = tokens.map((token) => ({ token, status: 'error' as const, error }));
  }

  for (const res of results) {
    if (res.status === 'invalid_token') await deps.rpc.call('delete_invalid_token', { p_push_token: res.token });
  }

  if (results.some((x) => x.status === 'ok')) {
    await record(true, null);
    return true;
  }
  if (results.length > 0 && results.every((x) => x.status === 'invalid_token')) {
    await record(false, 'NO_DEVICE');
    return false;
  }
  await record(false, results.find((x) => x.status === 'error')?.error ?? 'push failed');
  return false;
}
