import { optimizeReceipt } from '../../src/receipts/optimize';
import { createSupabase } from '../../src/supabase';

jest.mock('expo-image-manipulator', () => {
  const OUT = { uri: 'file:///cache/manipulated.jpg', width: 1600, height: 1200 };
  const saveAsync = jest.fn(async () => OUT);
  const imageRef = { width: 1600, height: 1200, saveAsync };
  const context: any = {};
  context.resize = jest.fn(() => context);
  context.rotate = jest.fn(() => context);
  context.crop = jest.fn(() => context);
  context.flip = jest.fn(() => context);
  context.reset = jest.fn(() => context);
  context.renderAsync = jest.fn(async () => imageRef);
  return {
    __esModule: true,
    SaveFormat: { JPEG: 'jpeg', PNG: 'png', WEBP: 'webp' },
    FlipType: { Vertical: 'vertical', Horizontal: 'horizontal' },
    manipulateAsync: jest.fn(async () => OUT),
    ImageManipulator: { manipulate: jest.fn(() => context) },
    useImageManipulator: jest.fn(() => context),
    __saveAsync: saveAsync,
    __context: context,
  };
});

const manipulator = jest.requireMock('expo-image-manipulator') as any;

function saveOptionsUsed(): any[] {
  const legacy = (manipulator.manipulateAsync.mock.calls as any[]).map((c) => c[2]);
  const modern = (manipulator.__saveAsync.mock.calls as any[]).map((c) => c[0]);
  return [...legacy, ...modern].filter(Boolean);
}

function resizeArgsUsed(): any[] {
  const legacy = (manipulator.manipulateAsync.mock.calls as any[])
    .flatMap((c) => (Array.isArray(c[1]) ? c[1] : []))
    .filter((a: any) => a && a.resize)
    .map((a: any) => a.resize);
  const modern = (manipulator.__context.resize.mock.calls as any[]).map((c) => c[0]);
  return [...legacy, ...modern];
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('E1-08 optimizeReceipt', () => {
  it('converts a HEIC picker file to JPEG with compress 0.7 and a .jpg name', async () => {
    const input = { uri: 'file:///picked/IMG_0001.HEIC', name: 'IMG_0001.HEIC', type: 'image/heic' };

    const out = await optimizeReceipt(input);

    expect(out.type).toBe('image/jpeg');
    expect(out.name).toMatch(/\.jpg$/);
    expect(out.uri).toBe('file:///cache/manipulated.jpg');

    const opts = saveOptionsUsed();
    expect(opts.length).toBeGreaterThan(0);
    expect(opts).toEqual(expect.arrayContaining([expect.objectContaining({ compress: 0.7, format: 'jpeg' })]));
  });

  it('always returns image/jpeg also for a PNG input', async () => {
    const out = await optimizeReceipt({ uri: 'file:///picked/shot.png', name: 'shot.png', type: 'image/png' });

    expect(out.type).toBe('image/jpeg');
    expect(out.name).toMatch(/\.jpg$/);
  });

  it('never resizes the longer side above 1600 px', async () => {
    await optimizeReceipt({ uri: 'file:///picked/big.jpg', name: 'big.jpg', type: 'image/jpeg' });

    for (const r of resizeArgsUsed()) {
      if (r.width != null) expect(r.width).toBeLessThanOrEqual(1600);
      if (r.height != null) expect(r.height).toBeLessThanOrEqual(1600);
    }
  });
});

describe('E1-08 createSupabase', () => {
  it('throws a readable error when EXPO_PUBLIC_SUPABASE_URL is missing', () => {
    expect(() => createSupabase({ EXPO_PUBLIC_SUPABASE_ANON_KEY: 'anon-key' } as any)).toThrow(/EXPO_PUBLIC_SUPABASE_URL/);
  });

  it('throws a readable error when EXPO_PUBLIC_SUPABASE_ANON_KEY is missing', () => {
    expect(() => createSupabase({ EXPO_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321' } as any)).toThrow(
      /EXPO_PUBLIC_SUPABASE_ANON_KEY/,
    );
  });

  it('throws when both variables are missing', () => {
    expect(() => createSupabase({} as any)).toThrow();
  });
});
