import { describe, it, expect } from 'vitest';
import { MAX_IMAGE_BYTES, validateImage } from '../../src/files/image.js';
import { heicBuffer, jpegBuffer, pngBuffer } from '../../src/testing/index.js';

function ftyp(brand: string, size = 32): Buffer {
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write(brand, 8, 'latin1');
  return buf;
}

describe('MAX_IMAGE_BYTES', () => {
  it('is 10 MB = 10 485 760 bytes', () => {
    expect(MAX_IMAGE_BYTES).toBe(10_485_760);
  });
});

describe('validateImage', () => {
  it('recognizes JPEG by signature FF D8 FF', () => {
    expect(validateImage(jpegBuffer())).toMatchObject({ contentType: 'image/jpeg', ext: 'jpg' });
  });

  it('recognizes PNG by signature', () => {
    expect(validateImage(pngBuffer())).toMatchObject({ contentType: 'image/png', ext: 'png' });
  });

  it('recognizes HEIC from helper buffer', () => {
    expect(validateImage(heicBuffer())).toMatchObject({ contentType: 'image/heic', ext: 'heic' });
  });

  it.each(['heic', 'heix', 'hevc', 'mif1', 'msf1'])('recognizes HEIC brand %s', (brand) => {
    expect(validateImage(ftyp(brand))).toMatchObject({ contentType: 'image/heic', ext: 'heic' });
  });

  it.each(['mp42', 'isom', 'avif', 'qt  '])('rejects other ftyp brand %s', (brand) => {
    expect(validateImage(ftyp(brand))).toBeNull();
  });

  it('rejects ftyp not at byte 4', () => {
    const buf = Buffer.alloc(32);
    buf.write('ftypheic', 0, 'latin1');
    expect(validateImage(buf)).toBeNull();
  });

  it('rejects an empty buffer', () => {
    expect(validateImage(Buffer.alloc(0))).toBeNull();
  });

  it('rejects truncated signatures', () => {
    expect(validateImage(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(validateImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]))).toBeNull();
  });

  it('rejects unsupported formats (GIF, PDF, text, almost-PNG)', () => {
    expect(validateImage(Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'))).toBeNull();
    expect(validateImage(Buffer.from('%PDF-1.7\n', 'latin1'))).toBeNull();
    expect(validateImage(Buffer.from('hello world, not an image'))).toBeNull();
    expect(validateImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b, 0, 0]))).toBeNull();
    expect(validateImage(Buffer.from([0xff, 0xd8, 0xfe, 0x00]))).toBeNull();
  });

  it('accepts an image of exactly 10 485 760 bytes', () => {
    const buf = jpegBuffer(10_485_760);
    expect(buf.length).toBe(10_485_760);
    expect(validateImage(buf)).toMatchObject({ contentType: 'image/jpeg', ext: 'jpg' });
  });

  it('rejects an image of 10 485 761 bytes', () => {
    const buf = jpegBuffer(10_485_761);
    expect(buf.length).toBe(10_485_761);
    expect(validateImage(buf)).toBeNull();
  });

  it('rejects an oversized PNG and HEIC too', () => {
    const png = Buffer.concat([pngBuffer(), Buffer.alloc(10_485_761 - pngBuffer().length)]);
    const heic = Buffer.concat([heicBuffer(), Buffer.alloc(10_485_761 - heicBuffer().length)]);
    expect(validateImage(png)).toBeNull();
    expect(validateImage(heic)).toBeNull();
  });
});
