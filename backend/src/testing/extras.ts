import type { FastifyInstance } from 'fastify';
import type {
  AuthVerifier,
  Db,
  Deps,
  OcrService,
  PushMessage,
  PushResult,
  PushService,
  Storage,
} from '../ports.js';
import { buildApp } from '../app.js';
import { createTestDb, FakeClock, FakeSleep } from './index.js';

export class DevAuth implements AuthVerifier {
  async verify(token: string): Promise<{ authId: string; email: string }> {
    const m = /^dev:(.+)$/.exec(token);
    if (!m) throw new Error('invalid dev token');
    return { authId: token, email: m[1] };
  }
}

type StorageMethod = 'put' | 'get' | 'delete' | 'signedUrl' | 'list';

export class FakeStorage implements Storage {
  objects = new Map<string, Buffer>();
  types = new Map<string, string>();
  signed: { url: string; ttlSeconds: number }[] = [];
  private failing = new Set<StorageMethod>();

  failNext(method: StorageMethod): void {
    this.failing.add(method);
  }

  private check(method: StorageMethod): void {
    if (this.failing.delete(method)) throw new Error(`injected storage failure: ${method}`);
  }

  async put(key: string, data: Buffer, contentType: string): Promise<string> {
    this.check('put');
    const url = `fake://${key}`;
    this.objects.set(url, data);
    this.types.set(url, contentType);
    return url;
  }

  async get(url: string): Promise<{ data: Buffer; contentType: string } | null> {
    this.check('get');
    const data = this.objects.get(url);
    if (!data) return null;
    return { data, contentType: this.types.get(url) ?? 'application/octet-stream' };
  }

  async delete(url: string): Promise<void> {
    this.check('delete');
    this.objects.delete(url);
    this.types.delete(url);
  }

  async signedUrl(url: string, ttlSeconds: number): Promise<string> {
    this.check('signedUrl');
    this.signed.push({ url, ttlSeconds });
    return `${url}?ttl=${ttlSeconds}`;
  }

  async list(prefix: string): Promise<string[]> {
    this.check('list');
    return [...this.objects.keys()].filter((u) => u.slice('fake://'.length).startsWith(prefix));
  }
}

export class FakeOcr implements OcrService {
  calls: { image: Buffer; contentType: string }[] = [];
  private text = '';
  private error: unknown;

  setText(text: string): void {
    this.text = text;
    this.error = undefined;
  }

  failWith(error: unknown): void {
    this.error = error;
  }

  async recognize(image: Buffer, contentType: string): Promise<string> {
    this.calls.push({ image, contentType });
    if (this.error !== undefined) throw this.error;
    return this.text;
  }
}

export class FakePush implements PushService {
  sent: PushMessage[] = [];
  invalidTokens = new Set<string>();
  failTokens = new Set<string>();
  private failCount = 0;
  private handler?: (messages: PushMessage[]) => void | Promise<void>;

  failTimes(n: number): void {
    this.failCount = n;
  }

  onSend(fn: (messages: PushMessage[]) => void | Promise<void>): void {
    this.handler = fn;
  }

  async send(messages: PushMessage[]): Promise<PushResult[]> {
    this.sent.push(...messages);
    if (this.handler) await this.handler(messages);
    if (this.failCount > 0) {
      this.failCount--;
      return messages.map((m) => ({ token: m.token, status: 'error' as const, error: 'injected push failure' }));
    }
    return messages.map((m): PushResult => {
      if (this.invalidTokens.has(m.token)) return { token: m.token, status: 'invalid_token' };
      if (this.failTokens.has(m.token)) return { token: m.token, status: 'error', error: 'injected push failure' };
      return { token: m.token, status: 'ok' };
    });
  }
}

export function faultyDb(inner: Db, opts: { failOn: RegExp; times?: number }): Db {
  let remaining = opts.times ?? Infinity;
  const wrap = (db: Db): Db => ({
    async query(sql, params) {
      opts.failOn.lastIndex = 0;
      if (remaining > 0 && opts.failOn.test(sql)) {
        remaining--;
        throw new Error('injected db failure');
      }
      return db.query(sql, params);
    },
    transaction: (fn) => db.transaction((tx) => fn(wrap(tx))),
  });
  return wrap(inner);
}

export async function createTestApp(
  opts: {
    configure?: (app: FastifyInstance) => void;
    deps?: Partial<Deps>;
    wrapDb?: (db: Db) => Db;
    until?: string;
  } = {},
) {
  const db = await createTestDb({ until: opts.until });
  const fakes = {
    clock: new FakeClock('2026-06-15T10:00:00Z'),
    sleep: new FakeSleep(),
    storage: new FakeStorage(),
    ocr: new FakeOcr(),
    push: new FakePush(),
  };
  const deps: Deps = {
    db: opts.wrapDb ? opts.wrapDb(db) : db,
    ...fakes,
    auth: new DevAuth(),
    ...opts.deps,
  };
  const app = buildApp(deps);
  opts.configure?.(app);
  await app.ready();
  return {
    app,
    db,
    deps,
    fakes,
    headers: (email = 'user@example.com'): Record<string, string> => ({ authorization: `Bearer dev:${email}` }),
    close: async (): Promise<void> => {
      await app.close();
      await db.close();
    },
  };
}

export function multipart(
  fields: Record<string, string>,
  files: Record<string, { filename: string; contentType: string; data: Buffer }> = {},
): { payload: Buffer; headers: Record<string, string> } {
  const boundary = '----wtboundary' + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`),
      Buffer.from(value, 'utf8'),
      Buffer.from('\r\n'),
    );
  }
  for (const [name, f] of Object.entries(files)) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
      ),
      f.data,
      Buffer.from('\r\n'),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

function padded(head: Buffer, size?: number): Buffer {
  if (size === undefined) return head;
  const out = Buffer.alloc(size);
  head.copy(out, 0, 0, Math.min(head.length, size));
  return out;
}

export const jpegBuffer = (size?: number): Buffer =>
  padded(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]), size);

export const pngBuffer = (): Buffer =>
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

export const heicBuffer = (): Buffer =>
  Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x18]), Buffer.from('ftypheic'), Buffer.alloc(12)]);
