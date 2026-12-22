import React from 'react';
import { screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productDetailsFixture } from '../../src/testing/fixtures';
import type { ProductDetails, Warranty } from '../../src/api/types';

jest.mock('expo-router', () => {
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), navigate: jest.fn(), canGoBack: jest.fn(() => true) };
  const Passthrough = ({ children }: any) => children ?? null;
  const Stack: any = Passthrough;
  Stack.Screen = () => null;
  return {
    router,
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    useGlobalSearchParams: jest.fn(() => ({})),
    useSegments: jest.fn(() => []),
    usePathname: jest.fn(() => '/'),
    useFocusEffect: jest.fn(),
    useNavigation: jest.fn(() => ({ setOptions: jest.fn(), goBack: jest.fn(), addListener: jest.fn(() => jest.fn()) })),
    Stack,
    Slot: Passthrough,
    Redirect: () => null,
    Link: Passthrough,
  };
});

const srcDir = join(__dirname, '..', '..', 'src');

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

function findExport(name: string): any {
  const re = new RegExp(
    `export\\s+(default\\s+)?(async\\s+)?(const|let|function|class)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`,
  );
  const appDir = join(srcDir, 'app');
  const files = walk(srcDir)
    .filter((f) => /\.(tsx?|jsx?)$/.test(f) && !/\.test\./.test(f) && relative(appDir, f).startsWith('..'))
    .filter((f) => re.test(readFileSync(f, 'utf8')))
    .sort((a, b) => Number(!basename(a).startsWith(name)) - Number(!basename(b).startsWith(name)));
  for (const f of files) {
    const mod = require(f);
    const value = mod[name] ?? (basename(f).startsWith(name) ? mod.default : undefined);
    if (value) return value;
  }
  throw new Error(`${name} is not exported from any module in src/`);
}

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  const children = node.children ?? [];
  return children.map(textOf).join(' ');
}

const warranty = (o: Partial<Warranty> & Pick<Warranty, 'type'>): Warranty =>
  ({
    period_months: o.type === 'statutory' ? 24 : 36,
    expiry_date: '2028-03-15',
    remaining_days: 400,
    state: 'active',
    terms: null,
    ...o,
  }) as Warranty;

const details = (overrides: Partial<ProductDetails> = {}) =>
  productDetailsFixture({
    product_id: 7,
    brand: 'Sennheiser',
    model: 'HD-660S',
    serial_number: 'SN-778899',
    store_name: 'MediaMarkt',
    purchase_date: '2026-03-15',
    ...overrides,
  });

async function renderDetails(d: ProductDetails) {
  const ProductDetailsScreen = findExport('ProductDetailsScreen');
  const getProduct = jest.fn(async () => d);
  renderWithProviders(<ProductDetailsScreen productId={d.product_id} />, { api: { getProduct } });
  await waitFor(() => expect(screen.getByTestId('warranty-statutory')).toBeTruthy());
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('fixtures (additive warranty fields)', () => {
  it('productDetailsFixture by default carries a statutory warranty record', () => {
    const d = productDetailsFixture();
    expect(Array.isArray(d.warranties)).toBe(true);
    const statutory = d.warranties.find((w) => w.type === 'statutory');
    expect(statutory).toBeDefined();
    expect(statutory).toMatchObject({ type: 'statutory', period_months: 24 });
    expect(statutory!.expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(['active', 'expiring_soon', 'expired']).toContain(statutory!.state);
    expect(typeof statutory!.remaining_days).toBe('number');
    expect(statutory).toHaveProperty('terms');
  });

  it('productDetailsFixture keeps the earlier fields and honours a warranties override', () => {
    const own = [warranty({ type: 'commercial', period_months: 12, expiry_date: '2027-01-10', terms: 'Store' })];
    const d = productDetailsFixture({ product_id: 9, warranties: own });
    expect(d).toMatchObject({ product_id: 9, warranties: own });
    for (const key of ['brand', 'model', 'serial_number', 'store_name', 'purchase_date', 'created_at', 'receipt_url', 'last_service_date']) {
      expect(d).toHaveProperty(key);
    }
  });
});

describe('ProductDetailsScreen warranties', () => {
  it('shows commercial and statutory warranty with status and expiry date (found by type, not order)', async () => {
    await renderDetails(
      details({
        warranties: [
          warranty({ type: 'statutory', period_months: 24, expiry_date: '2028-03-15', remaining_days: 449, state: 'active' }),
          warranty({ type: 'commercial', period_months: 36, expiry_date: '2029-03-15', remaining_days: 814, state: 'active', terms: 'Manufacturer 3y' }),
        ],
      }),
    );
    const commercial = textOf(screen.getByTestId('warranty-commercial'));
    const statutory = textOf(screen.getByTestId('warranty-statutory'));
    expect(commercial).toContain('2029-03-15');
    expect(commercial).toMatch(/active/i);
    expect(commercial).not.toMatch(/expired/i);
    expect(commercial).not.toContain('2028-03-15');
    expect(statutory).toContain('2028-03-15');
    expect(statutory).toMatch(/active/i);
    expect(statutory).not.toMatch(/expired/i);
    expect(statutory).not.toContain('2029-03-15');
    expect(screen.queryByText('No commercial warranty')).toBeNull();
  });

  it('shows "No commercial warranty" when the product has only the statutory record', async () => {
    await renderDetails(
      details({
        warranties: [warranty({ type: 'statutory', period_months: 24, expiry_date: '2028-03-15', remaining_days: 449, state: 'active' })],
      }),
    );
    expect(screen.getByText('No commercial warranty')).toBeTruthy();
    const statutory = textOf(screen.getByTestId('warranty-statutory'));
    expect(statutory).toContain('2028-03-15');
    expect(statutory).toMatch(/active/i);
    expect(screen.queryByText(/\bnull\b/)).toBeNull();
    expect(screen.queryByText(/\bundefined\b/)).toBeNull();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('shows an expired commercial warranty next to an active statutory one', async () => {
    await renderDetails(
      details({
        purchase_date: '2026-01-31',
        warranties: [
          warranty({ type: 'commercial', period_months: 1, expiry_date: '2026-02-28', remaining_days: -297, state: 'expired' }),
          warranty({ type: 'statutory', period_months: 24, expiry_date: '2028-01-31', remaining_days: 405, state: 'active' }),
        ],
      }),
    );
    const commercial = textOf(screen.getByTestId('warranty-commercial'));
    const statutory = textOf(screen.getByTestId('warranty-statutory'));
    expect(commercial).toContain('2026-02-28');
    expect(commercial).toMatch(/expired/i);
    expect(statutory).toContain('2028-01-31');
    expect(statutory).toMatch(/active/i);
    expect(statutory).not.toMatch(/expired/i);
    expect(screen.queryByText('No commercial warranty')).toBeNull();
  });

  it('shows both warranties as expired with their dates (leap-day purchase)', async () => {
    await renderDetails(
      details({
        purchase_date: '2024-02-29',
        warranties: [
          warranty({ type: 'commercial', period_months: 12, expiry_date: '2025-02-28', remaining_days: -660, state: 'expired' }),
          warranty({ type: 'statutory', period_months: 24, expiry_date: '2026-02-28', remaining_days: -295, state: 'expired' }),
        ],
      }),
    );
    const commercial = textOf(screen.getByTestId('warranty-commercial'));
    const statutory = textOf(screen.getByTestId('warranty-statutory'));
    expect(commercial).toContain('2025-02-28');
    expect(commercial).toMatch(/expired/i);
    expect(statutory).toContain('2026-02-28');
    expect(statutory).toMatch(/expired/i);
  });

  it('a warranty expiring today (0 days remaining) is shown as not expired', async () => {
    await renderDetails(
      details({
        purchase_date: '2024-12-22',
        warranties: [
          warranty({ type: 'statutory', period_months: 24, expiry_date: '2026-12-22', remaining_days: 0, state: 'active' }),
        ],
      }),
    );
    const statutory = textOf(screen.getByTestId('warranty-statutory'));
    expect(statutory).toContain('2026-12-22');
    expect(statutory).toMatch(/active|expiring/i);
    expect(statutory).not.toMatch(/expired/i);
    expect(screen.getByText('No commercial warranty')).toBeTruthy();
  });
});
