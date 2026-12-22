import type { Deps } from '../_shared/ports.ts';
import { json, readJson } from '../_shared/http.ts';
import { parseReceiptText } from '../_shared/parse.ts';

const BUCKET = 'receipts';
const MAX_BYTES = 2 * 1024 * 1024;

function detectType(b: Uint8Array): 'image/jpeg' | 'image/png' | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length >= 8 && png.every((v, i) => b[i] === v)) return 'image/png';
  return null;
}

export async function handle(req: Request, deps: Deps): Promise<Response> {
  const fail = async (code: string, message: string, remove?: string) => {
    if (remove) {
      try {
        await deps.files.remove(BUCKET, [remove]);
      } catch {
        // best effort
      }
    }
    try {
      await deps.rpc.call('log_error', { p_flow: 'FLOW_2', p_error_code: code, p_message: message, p_context: null });
    } catch {
      // logging must not mask the result
    }
    return json({ ok: false, code });
  };

  if (!deps.userId) return json({ ok: false, code: 'UNAUTHENTICATED' });

  try {
    const body = await readJson(req);
    const path = body?.path;
    const prefix = `${deps.userId}/`;
    if (typeof path !== 'string' || !path.startsWith(prefix) || path.length === prefix.length || path.includes('..')) {
      return await fail('IMAGE_INVALID', 'ocr-receipt: invalid path');
    }

    let file: Awaited<ReturnType<Deps['files']['download']>>;
    try {
      file = await deps.files.download(BUCKET, path);
    } catch (e) {
      return await fail('UPLOAD_FAILED', `ocr-receipt: download failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!file) return await fail('IMAGE_INVALID', 'ocr-receipt: image not found');

    const type = detectType(file.data);
    if (!type || file.data.length > MAX_BYTES) {
      return await fail('IMAGE_INVALID', 'ocr-receipt: unsupported image', path);
    }

    let text: string;
    try {
      text = await deps.ocr.recognize(file.data, type);
    } catch (e) {
      return await fail('OCR_FAILED', `ocr-receipt: ${e instanceof Error ? e.message : String(e)}`, path);
    }

    const parsed = parseReceiptText(text ?? '', deps.clock.today());
    if (parsed.unreadable) return await fail('OCR_UNREADABLE', 'ocr-receipt: receipt unreadable', path);

    const res = await deps.rpc.call<{ ok: boolean; draft_id?: number; code?: string }>('create_ocr_draft', {
      p_raw_image_path: path,
      p_extracted_data: parsed.fields,
    });
    if (!res?.ok) return json({ ok: false, code: res?.code ?? 'INTERNAL_ERROR' });
    return json({ ok: true, draft_id: res.draft_id, raw_image_path: path, extracted_data: parsed.fields });
  } catch (e) {
    return await fail('INTERNAL_ERROR', e instanceof Error ? e.message : String(e));
  }
}
