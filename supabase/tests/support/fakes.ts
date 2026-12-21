import type { Clock, FileStore, OcrService, PushMessage, PushResult, PushService } from '../../functions/_shared/ports.ts';

export class FakeClock implements Clock {
  private ms: number;
  constructor(iso = '2026-06-15T10:00:00Z') {
    this.ms = new Date(iso).getTime();
  }
  now(): Date {
    return new Date(this.ms);
  }
  today(): string {
    return this.now().toISOString().slice(0, 10);
  }
  set(iso: string): void {
    this.ms = new Date(iso).getTime();
  }
  advanceMinutes(n: number): void {
    this.ms += n * 60_000;
  }
  advanceDays(n: number): void {
    this.ms += n * 86_400_000;
  }
}

export class FakeOcr implements OcrService {
  calls: { image: Uint8Array; contentType: string }[] = [];
  private text = '';
  private error: Error | null = null;
  setText(text: string): void {
    this.text = text;
    this.error = null;
  }
  failWith(err: Error): void {
    this.error = err;
  }
  async recognize(image: Uint8Array, contentType: string): Promise<string> {
    this.calls.push({ image, contentType });
    if (this.error) throw this.error;
    return this.text;
  }
}

export class FakePush implements PushService {
  sent: PushMessage[] = [];
  invalidTokens = new Set<string>();
  failTokens = new Set<string>();
  private failures = 0;
  failTimes(n: number): void {
    this.failures = n;
  }
  async send(messages: PushMessage[]): Promise<PushResult[]> {
    if (this.failures > 0) {
      this.failures--;
      return messages.map((m) => ({ token: m.token, status: 'error' as const, error: 'push failed' }));
    }
    return messages.map((m): PushResult => {
      if (this.invalidTokens.has(m.token)) return { token: m.token, status: 'invalid_token' };
      if (this.failTokens.has(m.token)) return { token: m.token, status: 'error', error: 'push failed' };
      this.sent.push(m);
      return { token: m.token, status: 'ok' };
    });
  }
}

type Op = 'download' | 'upload' | 'remove' | 'list' | 'signedUrl';

export class FakeFileStore implements FileStore {
  objects = new Map<string, Uint8Array>();
  signed: { bucket: string; path: string; ttlSeconds: number }[] = [];
  private types = new Map<string, string>();
  private created = new Map<string, string>();
  private failing = new Set<Op>();

  failNext(op: Op): void {
    this.failing.add(op);
  }
  setCreatedAt(bucket: string, path: string, iso: string): void {
    this.created.set(`${bucket}/${path}`, iso);
  }
  private check(op: Op): void {
    if (this.failing.delete(op)) throw new Error(`${op} failed`);
  }

  async download(bucket: string, path: string) {
    this.check('download');
    const key = `${bucket}/${path}`;
    const data = this.objects.get(key);
    if (!data) return null;
    return { data, contentType: this.types.get(key) ?? 'application/octet-stream' };
  }
  async upload(bucket: string, path: string, data: Uint8Array, contentType: string) {
    this.check('upload');
    const key = `${bucket}/${path}`;
    this.objects.set(key, data);
    this.types.set(key, contentType);
    this.created.set(key, new Date().toISOString());
  }
  async remove(bucket: string, paths: string[]) {
    this.check('remove');
    for (const p of paths) {
      const key = `${bucket}/${p}`;
      this.objects.delete(key);
      this.types.delete(key);
      this.created.delete(key);
    }
  }
  async list(bucket: string, prefix: string) {
    this.check('list');
    const start = `${bucket}/`;
    const out: { path: string; createdAt: string }[] = [];
    for (const key of this.objects.keys()) {
      if (!key.startsWith(start)) continue;
      const path = key.slice(start.length);
      if (path.startsWith(prefix)) out.push({ path, createdAt: this.created.get(key) ?? new Date().toISOString() });
    }
    return out;
  }
  async signedUrl(bucket: string, path: string, ttlSeconds: number) {
    this.check('signedUrl');
    this.signed.push({ bucket, path, ttlSeconds });
    return `https://fake.storage.test/${bucket}/${path}?ttl=${ttlSeconds}`;
  }
}

export function jpegBytes(size = 16): Uint8Array {
  const out = new Uint8Array(Math.max(size, 4));
  out.set([0xff, 0xd8, 0xff, 0xe0]);
  out.fill(0x11, 4);
  return out;
}

export function pngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
}
