import { describe, it, expect, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('createServer data dir', () => {
  it('creates a missing nested DATA_DIR', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const root = await mkdtemp(join(tmpdir(), 'wt-datadir-'));
    const server = await createServer({ DATA_DIR: join(root, 'missing', '.data'), PORT: '0' });
    try {
      const res = await server.app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
    } finally {
      await server.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
});
