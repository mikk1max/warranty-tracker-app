export const MAX_IMAGE_BYTES = 10_485_760;

export type ValidImage = { contentType: string; ext: string };

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'mif1', 'msf1']);
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function validateImage(data: Buffer): ValidImage | null {
  if (data.length === 0 || data.length > MAX_IMAGE_BYTES) return null;
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { contentType: 'image/jpeg', ext: 'jpg' };
  }
  if (data.length >= 8 && PNG_SIGNATURE.every((b, i) => data[i] === b)) {
    return { contentType: 'image/png', ext: 'png' };
  }
  if (data.length >= 12 && data.toString('latin1', 4, 8) === 'ftyp') {
    if (HEIC_BRANDS.has(data.toString('latin1', 8, 12))) return { contentType: 'image/heic', ext: 'heic' };
  }
  return null;
}
