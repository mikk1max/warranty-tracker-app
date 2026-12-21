import { describe, it, expect } from 'vitest';
import type { AuthVerifier, Db, OcrService, PushMessage, PushService, Storage } from '../../src/ports.js';
import {
  createTestDb,
  DevAuth,
  FakeOcr,
  FakePush,
  FakeStorage,
  faultyDb,
  heicBuffer,
  jpegBuffer,
  multipart,
  pngBuffer,
} from '../../src/testing/index.js';

const msg = (token: string, product_id = 1): PushMessage => ({
  token,
  title: 'Warranty expiring',
  body: 'Brand Model: statutory warranty expires in 7 days',
  data: { product_id },
});

describe('DevAuth', () => {
  it('maps dev:<email> to authId and email', async () => {
    const auth: AuthVerifier = new DevAuth();
    await expect(auth.verify('dev:user@example.com')).resolves.toMatchObject({
      authId: 'dev:user@example.com',
      email: 'user@example.com',
    });
  });

  it.each(['', 'user@example.com', 'prod:user@example.com', 'Bearer dev:user@example.com'])(
    'rejects %j',
    async (token) => {
      await expect(new DevAuth().verify(token)).rejects.toBeDefined();
    },
  );
});

describe('FakeStorage', () => {
  it('put returns fake://<key> and stores the object', async () => {
    const s = new FakeStorage();
    const storage: Storage = s;
    const data = Buffer.from('hello');
    const url = await storage.put('receipts/a.jpg', data, 'image/jpeg');
    expect(url).toBe('fake://receipts/a.jpg');
    expect(s.objects.get(url)?.equals(data)).toBe(true);
    const got = await storage.get(url);
    expect(got).not.toBeNull();
    expect(got!.data.equals(data)).toBe(true);
    expect(got!.contentType).toBe('image/jpeg');
  });

  it('get returns null for a missing object', async () => {
    const s = new FakeStorage();
    expect(await s.get('fake://receipts/missing.jpg')).toBeNull();
  });

  it('delete removes the object', async () => {
    const s = new FakeStorage();
    const url = await s.put('receipts/a.png', Buffer.from([1]), 'image/png');
    await s.delete(url);
    expect(s.objects.has(url)).toBe(false);
    expect(await s.get(url)).toBeNull();
  });

  it('signedUrl returns <url>?ttl=<ttl> and records the call', async () => {
    const s = new FakeStorage();
    const url = await s.put('receipts/a.jpg', Buffer.from([1]), 'image/jpeg');
    expect(await s.signedUrl(url, 900)).toBe('fake://receipts/a.jpg?ttl=900');
    expect(await s.signedUrl(url, 86400)).toBe('fake://receipts/a.jpg?ttl=86400');
    expect(s.signed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url, ttlSeconds: 900 }),
        expect.objectContaining({ url, ttlSeconds: 86400 }),
      ]),
    );
    expect(s.signed).toHaveLength(2);
  });

  it('list returns object URLs of keys starting with the prefix', async () => {
    const s = new FakeStorage();
    const r1 = await s.put('receipts/a.jpg', Buffer.from([1]), 'image/jpeg');
    const r2 = await s.put('receipts/b.png', Buffer.from([2]), 'image/png');
    const e1 = await s.put('exports/1781517600-x.csv', Buffer.from('a'), 'text/csv');
    const receipts = await s.list('receipts/');
    expect([...receipts].sort()).toEqual([r1, r2].sort());
    expect(await s.list('exports/')).toEqual([e1]);
    expect(await s.list('nothing/')).toEqual([]);
  });

  it.each(['put', 'get', 'delete', 'signedUrl', 'list'] as const)(
    'failNext(%s) makes only the next call of that method throw',
    async (method) => {
      const s = new FakeStorage();
      const url = await s.put('receipts/a.jpg', Buffer.from([1]), 'image/jpeg');
      const call = (): Promise<unknown> => {
        switch (method) {
          case 'put':
            return s.put('receipts/b.jpg', Buffer.from([2]), 'image/jpeg');
          case 'get':
            return s.get(url);
          case 'delete':
            return s.delete('fake://receipts/other.jpg');
          case 'signedUrl':
            return s.signedUrl(url, 900);
          case 'list':
            return s.list('receipts/');
        }
      };
      s.failNext(method);
      await expect(Promise.resolve().then(call)).rejects.toBeDefined();
      await call();
      await call();
    },
  );

  it('failNext on one method does not affect others', async () => {
    const s = new FakeStorage();
    s.failNext('delete');
    const url = await s.put('receipts/a.jpg', Buffer.from([1]), 'image/jpeg');
    expect(await s.get(url)).not.toBeNull();
    await expect(s.delete(url)).rejects.toBeDefined();
    expect(s.objects.has(url)).toBe(true);
  });

  it('failed put stores nothing', async () => {
    const s = new FakeStorage();
    s.failNext('put');
    await expect(s.put('receipts/a.jpg', Buffer.from([1]), 'image/jpeg')).rejects.toBeDefined();
    expect(s.objects.size).toBe(0);
  });
});

describe('FakeOcr', () => {
  it('returns the configured text and records calls', async () => {
    const o = new FakeOcr();
    const ocr: OcrService = o;
    o.setText('STORE XYZ\n2026-06-01');
    await expect(ocr.recognize(Buffer.from([1, 2]), 'image/jpeg')).resolves.toBe('STORE XYZ\n2026-06-01');
    expect(o.calls).toHaveLength(1);
    o.setText('second');
    await expect(ocr.recognize(Buffer.from([3]), 'image/png')).resolves.toBe('second');
    expect(o.calls).toHaveLength(2);
  });

  it('failWith makes recognize throw that error', async () => {
    const o = new FakeOcr();
    const err = new Error('vision down');
    o.failWith(err);
    await expect(o.recognize(Buffer.from([1]), 'image/jpeg')).rejects.toBe(err);
  });
});

describe('FakePush', () => {
  it('returns ok per message and records sent messages', async () => {
    const p = new FakePush();
    const push: PushService = p;
    const messages = [msg('t1', 1), msg('t2', 2)];
    const results = await push.send(messages);
    expect(results).toHaveLength(2);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ token: 't1', status: 'ok' }),
        expect.objectContaining({ token: 't2', status: 'ok' }),
      ]),
    );
    expect(p.sent).toEqual(expect.arrayContaining([expect.objectContaining(messages[0]), expect.objectContaining(messages[1])]));
  });

  it('invalidTokens and failTokens control per-token status', async () => {
    const p = new FakePush();
    p.invalidTokens.add('bad');
    p.failTokens.add('flaky');
    const results = await p.send([msg('good'), msg('bad'), msg('flaky')]);
    expect(results.find((r) => r.token === 'good')).toMatchObject({ status: 'ok' });
    expect(results.find((r) => r.token === 'bad')).toMatchObject({ status: 'invalid_token' });
    expect(results.find((r) => r.token === 'flaky')).toMatchObject({ status: 'error' });
  });

  it('failTimes(n) fails all messages for the first n calls only', async () => {
    const p = new FakePush();
    p.failTimes(2);
    const r1 = await p.send([msg('a'), msg('b')]);
    expect(r1.map((r) => r.status)).toEqual(['error', 'error']);
    const r2 = await p.send([msg('a')]);
    expect(r2.map((r) => r.status)).toEqual(['error']);
    const r3 = await p.send([msg('a'), msg('b')]);
    expect(r3.map((r) => r.status)).toEqual(['ok', 'ok']);
  });

  it('onSend is awaited before results are computed', async () => {
    const p = new FakePush();
    const seen: PushMessage[][] = [];
    p.onSend(async (messages) => {
      seen.push(messages);
      await Promise.resolve();
      p.invalidTokens.add('t1');
    });
    const results = await p.send([msg('t1'), msg('t2')]);
    expect(seen).toHaveLength(1);
    expect(seen[0].map((m) => m.token)).toEqual(['t1', 't2']);
    expect(results.find((r) => r.token === 't1')).toMatchObject({ status: 'invalid_token' });
    expect(results.find((r) => r.token === 't2')).toMatchObject({ status: 'ok' });
  });
});

describe('faultyDb', () => {
  async function setup(opts: { failOn: RegExp; times?: number }) {
    const inner = await createTestDb();
    const db: Db = faultyDb(inner, opts);
    return { inner, db };
  }

  it('passes non-matching queries through', async () => {
    const { db } = await setup({ failOn: /error_logs/i });
    await db.query("INSERT INTO users (auth_id, email) VALUES ($1, $2)", ['a', 'a@example.com']);
    const { rows } = await db.query<{ auth_id: string }>('SELECT auth_id FROM users');
    expect(rows).toEqual([expect.objectContaining({ auth_id: 'a' })]);
  });

  it('throws injected db failure on matching SQL, without limit by default', async () => {
    const { db, inner } = await setup({ failOn: /insert\s+into\s+users/i });
    for (let i = 0; i < 3; i++) {
      await expect(
        db.query('INSERT INTO users (auth_id, email) VALUES ($1, $2)', [`a${i}`, `a${i}@example.com`]),
      ).rejects.toThrow('injected db failure');
    }
    expect((await inner.query('SELECT user_id FROM users')).rows).toHaveLength(0);
  });

  it('times limits the number of failures', async () => {
    const { db } = await setup({ failOn: /insert\s+into\s+users/i, times: 1 });
    await expect(
      db.query('INSERT INTO users (auth_id, email) VALUES ($1, $2)', ['a', 'a@example.com']),
    ).rejects.toThrow('injected db failure');
    await db.query('INSERT INTO users (auth_id, email) VALUES ($1, $2)', ['b', 'b@example.com']);
    await db.query('INSERT INTO users (auth_id, email) VALUES ($1, $2)', ['c', 'c@example.com']);
    expect((await db.query('SELECT user_id FROM users')).rows).toHaveLength(2);
  });

  it('fails inside transaction too and the transaction rolls back', async () => {
    const { db, inner } = await setup({ failOn: /insert\s+into\s+error_logs/i });
    await expect(
      db.transaction(async (tx) => {
        await tx.query('INSERT INTO users (auth_id, email) VALUES ($1, $2)', ['a', 'a@example.com']);
        await tx.query("INSERT INTO error_logs (flow, error_code) VALUES ('SYSTEM', 'X')");
      }),
    ).rejects.toThrow('injected db failure');
    expect((await inner.query('SELECT user_id FROM users')).rows).toHaveLength(0);
  });

  it('transaction without matching SQL commits', async () => {
    const { db, inner } = await setup({ failOn: /never-matches/ });
    const result = await db.transaction(async (tx) => {
      await tx.query('INSERT INTO users (auth_id, email) VALUES ($1, $2)', ['a', 'a@example.com']);
      return 42;
    });
    expect(result).toBe(42);
    expect((await inner.query('SELECT user_id FROM users')).rows).toHaveLength(1);
  });
});

describe('image buffers', () => {
  it('jpegBuffer starts with FF D8 FF', () => {
    const b = jpegBuffer();
    expect(Buffer.isBuffer(b)).toBe(true);
    expect([...b.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
  });

  it('jpegBuffer(size) has exactly that size and keeps the signature', () => {
    for (const size of [100, 10_485_760, 10_485_761]) {
      const b = jpegBuffer(size);
      expect(b.length).toBe(size);
      expect([...b.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    }
  });

  it('pngBuffer starts with the PNG signature', () => {
    expect([...pngBuffer().subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });

  it('heicBuffer has ftyp at byte 4 and a HEIC brand', () => {
    const b = heicBuffer();
    expect(b.subarray(4, 8).toString('latin1')).toBe('ftyp');
    expect(['heic', 'heix', 'hevc', 'mif1', 'msf1']).toContain(b.subarray(8, 12).toString('latin1'));
  });
});

describe('multipart', () => {
  function parse(payload: unknown, contentType: string) {
    const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    expect(m).not.toBeNull();
    const boundary = (m![1] ?? m![2]).trim();
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload as string, 'utf8');
    const delim = Buffer.from(`--${boundary}`);
    const parts: { headers: string; body: Buffer }[] = [];
    let pos = buf.indexOf(delim);
    while (pos !== -1) {
      const start = pos + delim.length;
      if (buf.subarray(start, start + 2).toString() === '--') break;
      const next = buf.indexOf(delim, start);
      const raw = buf.subarray(start + 2, next - 2);
      const sep = raw.indexOf('\r\n\r\n');
      parts.push({ headers: raw.subarray(0, sep).toString('utf8'), body: raw.subarray(sep + 4) });
      pos = next;
    }
    return parts;
  }

  it('builds a multipart/form-data payload with fields and files', () => {
    const data = jpegBuffer(64);
    const { payload, headers } = multipart(
      { brand: 'Bosch', model: 'Serie 4', purchase_date: '2026-06-01' },
      { receipt: { filename: 'r.jpg', contentType: 'image/jpeg', data } },
    );
    const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] as string;
    expect(ct).toMatch(/^multipart\/form-data;\s*boundary=/i);

    const parts = parse(payload, ct);
    const byName = (name: string) => parts.find((p) => p.headers.includes(`name="${name}"`));
    expect(byName('brand')?.body.toString('utf8')).toBe('Bosch');
    expect(byName('model')?.body.toString('utf8')).toBe('Serie 4');
    expect(byName('purchase_date')?.body.toString('utf8')).toBe('2026-06-01');

    const file = byName('receipt');
    expect(file).toBeDefined();
    expect(file!.headers).toContain('filename="r.jpg"');
    expect(file!.headers.toLowerCase()).toContain('content-type: image/jpeg');
    expect(file!.body.equals(data)).toBe(true);
  });

  it('works with only fields', () => {
    const { payload, headers } = multipart({ brand: 'Zażółć' });
    const ct = Object.entries(headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] as string;
    const parts = parse(payload, ct);
    expect(parts).toHaveLength(1);
    expect(parts[0].body.toString('utf8')).toBe('Zażółć');
  });
});
