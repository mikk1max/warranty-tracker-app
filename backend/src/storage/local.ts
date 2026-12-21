import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { AppError } from '../errors.js';
import type { Clock, Storage } from '../ports.js';

const SCHEME = 'local://';
const META_DIR = '.meta';

export class LocalStorage implements Storage {
  private readonly dir: string;
  private readonly secret: string;
  private readonly clock: Clock;
  private readonly publicBaseUrl: string;

  constructor(opts: { dir: string; secret: string; clock: Clock; publicBaseUrl: string }) {
    this.dir = resolve(opts.dir);
    this.secret = opts.secret;
    this.clock = opts.clock;
    this.publicBaseUrl = opts.publicBaseUrl.replace(/\/+$/, '');
  }

  private keyOf(url: string): string {
    return url.startsWith(SCHEME) ? url.slice(SCHEME.length) : url;
  }

  private pathFor(base: string, key: string): string | null {
    const p = resolve(base, key);
    return p.startsWith(base + sep) ? p : null;
  }

  private filePath(key: string): string | null {
    const p = this.pathFor(this.dir, key);
    return p && !p.startsWith(join(this.dir, META_DIR) + sep) ? p : null;
  }

  private metaPath(key: string): string | null {
    return this.pathFor(join(this.dir, META_DIR), key + '.json');
  }

  async put(key: string, data: Buffer, contentType: string): Promise<string> {
    const file = this.filePath(key);
    const meta = this.metaPath(key);
    if (!file || !meta) throw new Error(`Invalid storage key: ${key}`);
    await mkdir(dirname(file), { recursive: true });
    await mkdir(dirname(meta), { recursive: true });
    await writeFile(file, data);
    await writeFile(meta, JSON.stringify({ contentType }));
    return SCHEME + key;
  }

  async get(url: string): Promise<{ data: Buffer; contentType: string } | null> {
    return this.getByKey(this.keyOf(url));
  }

  async getByKey(key: string): Promise<{ data: Buffer; contentType: string } | null> {
    const file = this.filePath(key);
    const meta = this.metaPath(key);
    if (!file || !meta) return null;
    try {
      const data = await readFile(file);
      let contentType = 'application/octet-stream';
      try {
        contentType = JSON.parse(await readFile(meta, 'utf8')).contentType ?? contentType;
      } catch {
        // missing metadata falls back to octet-stream
      }
      return { data, contentType };
    } catch {
      return null;
    }
  }

  async delete(url: string): Promise<void> {
    const key = this.keyOf(url);
    const file = this.filePath(key);
    const meta = this.metaPath(key);
    if (file) await rm(file, { force: true });
    if (meta) await rm(meta, { force: true });
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (rel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(join(this.dir, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const next = rel ? `${rel}/${e.name}` : e.name;
        if (next === META_DIR) continue;
        if (e.isDirectory()) await walk(next);
        else if (next.startsWith(prefix)) out.push(SCHEME + next);
      }
    };
    await walk('');
    return out;
  }

  private sign(key: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${key}\n${exp}`).digest('base64url');
  }

  verify(key: string, exp: string | undefined, sig: string | undefined): boolean {
    if (!exp || !sig || !/^\d+$/.test(exp)) return false;
    const expNum = Number(exp);
    if (expNum < Math.floor(this.clock.now().getTime() / 1000)) return false;
    const a = Buffer.from(this.sign(key, expNum));
    const b = Buffer.from(sig);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  async signedUrl(url: string, ttlSeconds: number): Promise<string> {
    const key = this.keyOf(url);
    const exp = Math.floor(this.clock.now().getTime() / 1000) + ttlSeconds;
    const encoded = key.split('/').map(encodeURIComponent).join('/');
    return `${this.publicBaseUrl}/files/${encoded}?exp=${exp}&sig=${this.sign(key, exp)}`;
  }
}

export function registerFileRoute(app: FastifyInstance, storage: LocalStorage): void {
  app.get('/files/*', async (req, reply) => {
    const key = (req.params as { '*': string })['*'];
    const { exp, sig } = req.query as { exp?: string; sig?: string };
    if (!storage.verify(key, exp, sig)) throw new AppError('FORBIDDEN', 403, 'Invalid or expired link');
    const obj = await storage.getByKey(key);
    if (!obj) throw new AppError('NOT_FOUND', 404, 'File not found');
    return reply.header('content-type', obj.contentType).send(obj.data);
  });
}
