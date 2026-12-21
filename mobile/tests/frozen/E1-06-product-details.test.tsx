import React from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productDetailsFixture } from '../../src/testing/fixtures';
import { ApiError, type ProductDetails } from '../../src/api/types';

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
    Stack,
    Slot: Passthrough,
    Redirect: () => null,
    Link: Passthrough,
  };
});

const { router, useLocalSearchParams, useGlobalSearchParams } = jest.requireMock('expo-router');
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

function findRoute(route: string): any {
  const appDir = join(srcDir, 'app');
  const file = walk(appDir).find((f) => {
    const rel = relative(appDir, f).split('\\').join('/');
    if (!/\.(tsx|ts|jsx|js)$/.test(rel)) return false;
    const segs = rel.replace(/\.(tsx|ts|jsx|js)$/, '').split('/').filter((s) => !/^\(.*\)$/.test(s));
    if (segs[segs.length - 1] === 'index') segs.pop();
    return '/' + segs.join('/') === route;
  });
  if (!file) throw new Error(`route ${route} not found in src/app`);
  return require(file).default;
}

function collectUris(node: any, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  const visit = (src: any) => {
    if (!src) return;
    if (typeof src === 'string') out.push(src);
    else if (Array.isArray(src)) src.forEach(visit);
    else if (typeof src === 'object' && typeof src.uri === 'string') out.push(src.uri);
  };
  const props = node.props ?? {};
  visit(props.source);
  visit(props.src);
  visit(props.uri);
  for (const child of node.children ?? []) collectUris(child, out);
  return out;
}

const RECEIPT = 'http://localhost:3000/files/receipts/abc.jpg?exp=1800000000&sig=deadbeef';

const details = (overrides: Partial<ProductDetails> = {}) =>
  productDetailsFixture({
    product_id: 7,
    brand: 'Sennheiser',
    model: 'HD-660S',
    serial_number: 'SN-778899',
    store_name: 'MediaMarkt',
    purchase_date: '2026-03-15',
    receipt_url: RECEIPT,
    ...overrides,
  });

beforeEach(() => {
  jest.clearAllMocks();
  useLocalSearchParams.mockImplementation(() => ({}));
  useGlobalSearchParams.mockImplementation(() => ({}));
});

describe('fixtures', () => {
  it('productDetailsFixture returns product details with overrides applied', () => {
    const d = productDetailsFixture({ product_id: 5, brand: 'Acme', serial_number: null });
    expect(d).toMatchObject({ product_id: 5, brand: 'Acme', serial_number: null });
    expect(typeof d.model).toBe('string');
    expect(d.purchase_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(d).toHaveProperty('store_name');
    expect(d).toHaveProperty('receipt_url');
    expect(d).toHaveProperty('created_at');
  });
});

describe('ProductDetailsScreen', () => {
  it('loads the product by id and shows brand, model, serial number, store and purchase date', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    const getProduct = jest.fn(async () => details());
    renderWithProviders(<ProductDetailsScreen productId={7} />, { api: { getProduct } });
    expect((await screen.findAllByText(/Sennheiser/)).length).toBeGreaterThan(0);
    expect(getProduct).toHaveBeenCalled();
    expect(String((getProduct.mock.calls[0] as any[])[0])).toBe('7');
    expect(screen.getAllByText(/HD-660S/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/SN-778899/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/MediaMarkt/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2026-03-15/).length).toBeGreaterThan(0);
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('shows the receipt preview from the signed receipt_url', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, { api: { getProduct: jest.fn(async () => details()) } });
    const preview = await screen.findByTestId('receipt-preview');
    expect(collectUris(preview)).toContain(RECEIPT);
  });

  it('renders optional fields that are null without printing "null"', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, {
      api: { getProduct: jest.fn(async () => details({ serial_number: null, store_name: null })) },
    });
    expect((await screen.findAllByText(/Sennheiser/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\bnull\b/)).toBeNull();
    expect(screen.queryByText(/\bundefined\b/)).toBeNull();
  });

  it('Edit Product navigates to /products/<id>/edit', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, { api: { getProduct: jest.fn(async () => details()) } });
    fireEvent.press(await screen.findByText('Edit Product'));
    expect(router.push).toHaveBeenCalledWith('/products/7/edit');
  });

  it('Delete Product navigates to /products/<id>/delete', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, { api: { getProduct: jest.fn(async () => details()) } });
    fireEvent.press(await screen.findByText('Delete Product'));
    expect(router.push).toHaveBeenCalledWith('/products/7/delete');
  });

  it('PRODUCT_NOT_FOUND (foreign or missing product) renders GeneralErrorScreen', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    const getProduct = jest.fn(async () => {
      throw new ApiError('PRODUCT_NOT_FOUND', 'Product not found');
    });
    renderWithProviders(<ProductDetailsScreen productId={999} />, { api: { getProduct } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getAllByText(/PRODUCT_NOT_FOUND/).length).toBeGreaterThan(0);
    expect(screen.queryByText('Edit Product')).toBeNull();
    expect(screen.queryByText('Delete Product')).toBeNull();
    fireEvent.press(screen.getByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it('a network error renders GeneralErrorScreen; Retry repeats the request and shows the product', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    const getProduct = jest
      .fn()
      .mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'Network request failed'))
      .mockResolvedValue(details());
    renderWithProviders(<ProductDetailsScreen productId={7} />, { api: { getProduct } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getAllByText(/NETWORK_ERROR/).length).toBeGreaterThan(0);
    const callsBefore = getProduct.mock.calls.length;
    fireEvent.press(screen.getByText('Retry'));
    expect((await screen.findAllByText(/Sennheiser/)).length).toBeGreaterThan(0);
    expect(getProduct.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(screen.getByText('Edit Product')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('while loading does not show product actions or an error', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    const getProduct = jest.fn(() => new Promise<any>(() => {}));
    renderWithProviders(<ProductDetailsScreen productId={7} />, { api: { getProduct } });
    await waitFor(() => expect(getProduct).toHaveBeenCalled());
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.queryByText(/Sennheiser/)).toBeNull();
  });
});

describe('route /products/[id]', () => {
  it('passes the id param to ProductDetailsScreen', async () => {
    useLocalSearchParams.mockImplementation(() => ({ id: '42' }));
    useGlobalSearchParams.mockImplementation(() => ({ id: '42' }));
    const Route = findRoute('/products/[id]');
    const getProduct = jest.fn(async () => details({ product_id: 42, brand: 'Dyson', model: 'V15-Detect' }));
    renderWithProviders(<Route />, { api: { getProduct } });
    expect((await screen.findAllByText(/Dyson/)).length).toBeGreaterThan(0);
    expect(String((getProduct.mock.calls[0] as any[])[0])).toBe('42');
    fireEvent.press(screen.getByText('Edit Product'));
    expect(router.push).toHaveBeenCalledWith('/products/42/edit');
  });
});
