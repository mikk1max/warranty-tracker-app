import type { Deps } from '../_shared/ports.ts';
import { json, readJson } from '../_shared/http.ts';
import { toCsv } from '../_shared/csv.ts';
import type { CsvRow } from '../_shared/csv.ts';
import { renderPdf } from '../_shared/pdf.ts';
import type { PdfItem } from '../_shared/pdf.ts';

const TTL_SECONDS = 86400;

type Item = {
  brand: string;
  model: string;
  serial_number: string | null;
  store_name: string | null;
  purchase_date: string;
  receipt_path: string | null;
  warranties: { type: string; expiry_date: string }[];
  repairs: { repair_date: string; description?: string | null; cost: number | null; service_center?: string | null }[];
};

const msg = (e: unknown) => `export-products: ${e instanceof Error ? e.message : String(e)}`;

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const logError = async (code: string, message: string) => {
    try {
      await deps.rpc.call('log_error', { p_flow: 'FLOW_6', p_error_code: code, p_message: message, p_context: null });
    } catch {
      // logging must not mask the result
    }
  };
  const fail = async (code: string, message: string) => {
    await logError(code, message);
    return json({ ok: false, code });
  };

  if (!deps.userId) return json({ ok: false, code: 'UNAUTHENTICATED' });

  try {
    const body = await readJson(req);
    const format = body?.format;
    if (format !== 'csv' && format !== 'pdf') {
      await logError('VALIDATION_ERROR', 'export-products: invalid format');
      return json({
        ok: false,
        code: 'VALIDATION_ERROR',
        fields: [{ field: 'format', message: 'Must be csv or pdf' }],
      });
    }

    const now = deps.clock.now();
    const data = await deps.rpc.call<{ ok: boolean; items?: Item[]; code?: string; fields?: unknown }>(
      'get_export_data',
      { p_product_ids: body?.product_ids ?? null, p_now: now.toISOString() },
    );
    if (!data?.ok) {
      return json({
        ok: false,
        code: data?.code ?? 'EXPORT_GENERATION_FAILED',
        ...(data?.fields ? { fields: data.fields } : {}),
      });
    }

    const receiptLink = async (path: string | null) => {
      if (!path || !path.startsWith(`${deps.userId}/`)) return null;
      if (path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) return null;
      return deps.files.signedUrl('receipts', path, TTL_SECONDS);
    };

    let bytes: Uint8Array;
    let contentType: string;
    let ext: string;
    let downloadUrl: string;

    if (format === 'pdf') {
      try {
        if (!deps.pdfFont) throw new Error('pdf font not available');
        const items: PdfItem[] = [];
        for (const it of data.items ?? []) {
          items.push({
            ...it,
            repairs: it.repairs ?? [],
            receipt_link: await receiptLink(it.receipt_path),
          });
        }
        bytes = await renderPdf(items, deps.pdfFont, now.toISOString().slice(0, 10));
      } catch (e) {
        return await fail('EXPORT_GENERATION_FAILED', msg(e));
      }
      contentType = 'application/pdf';
      ext = 'pdf';
    } else {
      try {
        const rows: CsvRow[] = [];
        for (const it of data.items ?? []) {
          const repairs = it.repairs ?? [];
          const cents = repairs.reduce((s, r) => s + Math.round(Number(r.cost ?? 0) * 100), 0);
          rows.push({
            brand: it.brand,
            model: it.model,
            serial_number: it.serial_number,
            store_name: it.store_name,
            purchase_date: it.purchase_date,
            statutory_expiry: it.warranties.find((w) => w.type === 'statutory')?.expiry_date ?? null,
            commercial_expiry: it.warranties.find((w) => w.type === 'commercial')?.expiry_date ?? null,
            last_service_date: repairs.reduce<string | null>(
              (m, r) => (m === null || r.repair_date > m ? r.repair_date : m),
              null,
            ),
            repairs_count: repairs.length,
            repairs_total_cost: cents / 100,
            receipt_link: await receiptLink(it.receipt_path),
          });
        }
        bytes = new TextEncoder().encode(toCsv(rows));
      } catch (e) {
        return await fail('STORAGE_ERROR', msg(e));
      }
      contentType = 'text/csv';
      ext = 'csv';
    }

    try {
      const path = `${deps.userId}/${Math.floor(now.getTime() / 1000)}-${crypto.randomUUID()}.${ext}`;
      await deps.files.upload('exports', path, bytes, contentType);
      downloadUrl = await deps.files.signedUrl('exports', path, TTL_SECONDS);
    } catch (e) {
      return await fail('STORAGE_ERROR', msg(e));
    }

    return json({
      ok: true,
      download_url: downloadUrl,
      expires_at: new Date(now.getTime() + TTL_SECONDS * 1000).toISOString(),
    });
  } catch (e) {
    return await fail('EXPORT_GENERATION_FAILED', e instanceof Error ? e.message : String(e));
  }
}
