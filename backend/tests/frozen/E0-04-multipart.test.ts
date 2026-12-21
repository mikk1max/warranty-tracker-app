import { describe, it, expect, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { readMultipart } from '../../src/files/multipart.js';
import { validateImage } from '../../src/files/image.js';
import { createTestApp, jpegBuffer, multipart, pngBuffer } from '../../src/testing/index.js';

type TestApp = Awaited<ReturnType<typeof createTestApp>>;

let current: TestApp | undefined;
afterEach(async () => {
  await current?.close();
  current = undefined;
});

function routes(app: FastifyInstance) {
  app.post('/__e004/upload', async (req) => {
    const { fields, files } = await readMultipart(req);
    const out: Record<string, unknown> = {};
    const entries = Object.entries(files) as [string, { filename: string; contentType: string; data: Buffer }][];
    for (const [name, f] of entries) {
      const detected = validateImage(f.data);
      out[name] = {
        filename: f.filename,
        declared: f.contentType,
        size: f.data.length,
        detected: detected ? detected.contentType : null,
        head: f.data.subarray(0, 4).toString('hex'),
      };
    }
    return { fields, files: out };
  });
}

async function setup(): Promise<TestApp> {
  current = await createTestApp({ configure: routes });
  return current;
}

async function upload(t: TestApp, fields: Record<string, string>, files?: Parameters<typeof multipart>[1]) {
  const mp = multipart(fields, files);
  return t.app.inject({
    method: 'POST',
    url: '/__e004/upload',
    payload: mp.payload,
    headers: { ...t.headers(), ...mp.headers },
  });
}

describe('readMultipart', () => {
  it('returns text fields as strings and files as buffers', async () => {
    const t = await setup();
    const res = await upload(
      t,
      { brand: 'Bosch', model: 'Serie 4', commercial_period_months: '24', store_name: '' },
      { receipt: { filename: 'r.png', contentType: 'image/png', data: pngBuffer() } },
    );
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      fields: { brand: 'Bosch', model: 'Serie 4', commercial_period_months: '24', store_name: '' },
      files: {
        receipt: {
          filename: 'r.png',
          declared: 'image/png',
          size: pngBuffer().length,
          detected: 'image/png',
          head: '89504e47',
        },
      },
    });
  });

  it('handles UTF-8 field values', async () => {
    const t = await setup();
    const res = await upload(t, { brand: 'Żółć', store_name: 'Media Ekspert Łódź' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ fields: { brand: 'Żółć', store_name: 'Media Ekspert Łódź' } });
  });

  it('returns an empty files map when no file is sent', async () => {
    const t = await setup();
    const res = await upload(t, { brand: 'A' });
    expect(res.statusCode).toBe(200);
    expect(res.json().files).toEqual({});
  });

  it('declared content type does not change detection', async () => {
    const t = await setup();
    const res = await upload(t, {}, {
      receipt: { filename: 'fake.png', contentType: 'image/png', data: Buffer.from('not an image at all') },
      image: { filename: 'photo.bin', contentType: 'application/octet-stream', data: jpegBuffer() },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      files: {
        receipt: { detected: null, declared: 'image/png' },
        image: { detected: 'image/jpeg' },
      },
    });
  });

  it('accepts a file of exactly 10 485 760 bytes (default multipart limit is raised)', async () => {
    const t = await setup();
    const data = jpegBuffer(10_485_760);
    const res = await upload(t, { brand: 'A' }, { receipt: { filename: 'big.jpg', contentType: 'image/jpeg', data } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      fields: { brand: 'A' },
      files: { receipt: { size: 10_485_760, detected: 'image/jpeg' } },
    });
  });

  it('a file of 10 485 761 bytes reaches the handler and is rejected by validation, not by the parser', async () => {
    const t = await setup();
    const data = jpegBuffer(10_485_761);
    const res = await upload(t, {}, { receipt: { filename: 'big.jpg', contentType: 'image/jpeg', data } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ files: { receipt: { detected: null } } });
  });
});
