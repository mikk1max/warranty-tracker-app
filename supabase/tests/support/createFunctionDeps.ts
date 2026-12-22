import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Deps, Rpc } from '../../functions/_shared/ports.ts';
import type { TestDb } from './createTestDb.ts';
import { FakeClock, FakeFileStore, FakeOcr, FakePush } from './fakes.ts';

const pdfFont = new Uint8Array(
  readFileSync(createRequire(import.meta.url).resolve('dejavu-fonts-ttf/ttf/DejaVuSans.ttf')),
);

export type FunctionDeps = Omit<Deps, 'files' | 'ocr' | 'push' | 'clock'> & {
  files: FakeFileStore;
  ocr: FakeOcr;
  push: FakePush;
  clock: FakeClock;
};

export function createFunctionDeps(db: TestDb, opts: { as?: string; cronSecret?: string } = {}): FunctionDeps {
  const target = opts.as ? db.asUser(opts.as) : db.asService();
  const rpc: Rpc = { call: (name, args) => target.rpc(name, args) };
  return {
    rpc,
    files: new FakeFileStore(),
    ocr: new FakeOcr(),
    push: new FakePush(),
    clock: new FakeClock('2026-06-15T10:00:00Z'),
    userId: opts.as ?? null,
    cronSecret: opts.cronSecret ?? 'test-cron-secret',
    pdfFont,
  };
}
