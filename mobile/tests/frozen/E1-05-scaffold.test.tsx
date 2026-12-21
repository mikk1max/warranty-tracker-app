import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { Platform } from 'react-native';

const root = join(__dirname, '..', '..');

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function routeOf(file: string): string | null {
  const rel = relative(join(root, 'src', 'app'), file).split('\\').join('/');
  if (!/\.(tsx|ts|jsx|js)$/.test(rel)) return null;
  const noExt = rel.replace(/\.(tsx|ts|jsx|js)$/, '');
  const segments = noExt.split('/').filter((s) => !/^\(.*\)$/.test(s));
  const last = segments[segments.length - 1];
  if (last.startsWith('_') || last.startsWith('+')) return null;
  if (last === 'index') segments.pop();
  return '/' + segments.join('/');
}

describe('mobile scaffold', () => {
  it('package.json has test and typecheck scripts and the core dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.scripts).toMatchObject({
      test: expect.stringMatching(/jest/),
      typecheck: expect.stringMatching(/tsc\s+--noEmit/),
    });
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect(deps.expo).toMatch(/58\./);
    for (const name of [
      'expo-router',
      '@tanstack/react-query',
      'expo-secure-store',
      'react-native-safe-area-context',
      'jest-expo',
      '@testing-library/react-native',
      'typescript',
    ]) {
      expect(deps).toHaveProperty([name]);
    }
  });

  it('package-lock.json is present and tsconfig is strict', () => {
    expect(existsSync(join(root, 'package-lock.json'))).toBe(true);
    expect(readFileSync(join(root, 'tsconfig.json'), 'utf8')).toMatch(/"strict"\s*:\s*true/);
  });

  it('jest uses the jest-expo/ios preset', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    const configs = ['jest.config.js', 'jest.config.ts', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.json']
      .map((f) => join(root, f))
      .filter(existsSync)
      .map((f) => readFileSync(f, 'utf8'));
    const text = [JSON.stringify(pkg.jest ?? {}), ...configs].join('\n');
    expect(text).toMatch(/jest-expo\/ios/);
    expect(Platform.OS).toBe('ios');
  });

  it('app.json has the identity, iOS settings and permission plugins', () => {
    const { expo } = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'));
    expect(expo).toMatchObject({
      name: 'Warranty Tracker',
      slug: 'warranty-tracker',
      scheme: 'warrantytracker',
      ios: expect.objectContaining({ bundleIdentifier: 'com.mikk1max.warrantytracker', supportsTablet: false }),
      android: expect.objectContaining({ package: 'com.mikk1max.warrantytracker' }),
    });
    const plugins: unknown[] = expo.plugins ?? [];
    const pluginName = (p: unknown) => (Array.isArray(p) ? p[0] : p);
    const names = plugins.map(pluginName);
    expect(names).toEqual(
      expect.arrayContaining(['expo-router', 'expo-secure-store', 'expo-notifications', 'expo-image-picker']),
    );
    const picker = plugins.find((p) => pluginName(p) === 'expo-image-picker');
    expect(Array.isArray(picker)).toBe(true);
    expect((picker as [string, Record<string, string>])[1]).toMatchObject({
      cameraPermission: 'Warranty Tracker uses the camera to photograph receipts.',
      photosPermission: 'Warranty Tracker uses your photos to attach receipts.',
    });
  });

  it('expo-router routes in src/app cover the route map', () => {
    const appDir = join(root, 'src', 'app');
    const files = walk(appDir);
    expect(files.some((f) => /^_layout\.(tsx|ts|jsx|js)$/.test(relative(appDir, f)))).toBe(true);
    const routes = files.map(routeOf).filter((r): r is string => r !== null);
    expect(routes).toEqual(
      expect.arrayContaining([
        '/sign-in',
        '/',
        '/products/new',
        '/products/[id]',
        '/products/[id]/edit',
        '/products/[id]/delete',
        '/products/[id]/repairs',
        '/products/[id]/repairs/new',
        '/export',
        '/ocr',
      ]),
    );
  });

  it('a global jest.setup.ts exists', () => {
    expect(existsSync(join(root, 'jest.setup.ts'))).toBe(true);
  });
});
