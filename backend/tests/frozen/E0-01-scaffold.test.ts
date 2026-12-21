import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

describe('backend scaffold', () => {
  it('package.json is ESM with test, typecheck and dev scripts', () => {
    const pkg = JSON.parse(readFileSync(root + 'package.json', 'utf8'));
    expect(pkg.type).toBe('module');
    expect(pkg.scripts).toMatchObject({
      test: expect.stringMatching(/vitest\s+run/),
      typecheck: expect.stringMatching(/tsc\s+--noEmit/),
      dev: expect.stringMatching(/src\/main\.ts/),
    });
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const name of ['typescript', 'vitest', '@electric-sql/pglite', 'pg']) {
      expect(deps, name).toHaveProperty([name]);
    }
  });

  it('package-lock.json is present', () => {
    expect(existsSync(root + 'package-lock.json')).toBe(true);
  });

  it('tsconfig.json enables strict mode', () => {
    const tsconfig = readFileSync(root + 'tsconfig.json', 'utf8');
    expect(tsconfig).toMatch(/"strict"\s*:\s*true/);
  });

  it('ports and Db adapters exist', () => {
    for (const f of ['src/ports.ts', 'src/db/pglite.ts', 'src/db/pg.ts', 'src/db/migrate.ts', 'src/testing/index.ts']) {
      expect(existsSync(root + f), f).toBe(true);
    }
  });

  it('pg adapter sets the session time zone to UTC', () => {
    const src = readFileSync(root + 'src/db/pg.ts', 'utf8');
    expect(src).toMatch(/TimeZone=UTC/);
  });
});
