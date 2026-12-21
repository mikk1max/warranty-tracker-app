import type { FastifyRequest } from 'fastify';

export const MULTIPART_FILE_LIMIT = 20 * 1024 * 1024;

export type UploadedFile = { filename: string; contentType: string; data: Buffer };

export async function readMultipart(
  req: FastifyRequest,
): Promise<{ fields: Record<string, string>; files: Record<string, UploadedFile> }> {
  const fields: Record<string, string> = {};
  const files: Record<string, UploadedFile> = {};
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      const data = await part.toBuffer();
      files[part.fieldname] = { filename: part.filename, contentType: part.mimetype, data };
    } else {
      fields[part.fieldname] = String(part.value ?? '');
    }
  }
  return { fields, files };
}
