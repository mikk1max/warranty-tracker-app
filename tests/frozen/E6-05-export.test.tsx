import React from 'react';
import { Linking } from 'react-native';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import * as fixtures from '../../src/testing/fixtures';
import { ApiError, type ProductDetails, type ProductListItem } from '../../src/api/types';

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

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const item = (overrides: Partial<ProductListItem>) => fixtures.productListItemFixture(overrides);

const details = (overrides: Partial<ProductDetails> = {}) => fixtures.productDetailsFixture(overrides);

const PRODUCTS: Record<number, ProductDetails> = {
  3: details({
    product_id: 3,
    brand: 'Sony',
    model: 'WH-1000XM5',
    purchase_date: '2026-03-15',
    warranties: [
      { type: 'commercial', period_months: 36, expiry_date: '2029-03-15', remaining_days: 814, state: 'active', terms: 'Door to door' },
      { type: 'statutory', period_months: 24, expiry_date: '2028-03-15', remaining_days: 449, state: 'active', terms: null },
    ],
    last_service_date: '2026-11-30',
  }),
  5: details({
    product_id: 5,
    brand: 'Bosch',
    model: 'Serie 6',
    purchase_date: '2024-08-31',
    warranties: [
      { type: 'statutory', period_months: 24, expiry_date: '2026-08-31', remaining_days: -113, state: 'expired', terms: null },
    ],
    last_service_date: null,
  }),
};

const getProductMock = () => jest.fn(async (id: number) => PRODUCTS[id] ?? details({ product_id: id, brand: `Brand${id}`, model: `Model${id}` }));

let openURL: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  useLocalSearchParams.mockImplementation(() => ({}));
  useGlobalSearchParams.mockImplementation(() => ({}));
  openURL = jest.spyOn(Linking, 'openURL').mockImplementation(async () => undefined);
});

afterEach(() => {
  openURL.mockRestore();
});

describe('ProductListScreen export selection', () => {
  const LIST = [
    item({ product_id: 1, brand: 'Apple', model: 'iPhone 15', badge: 'active', state: 'active' }),
    item({ product_id: 2, brand: 'Bosch', model: 'Serie 6', badge: 'expired', state: 'expired', days_remaining: -10, remaining_days: -10 }),
    item({ product_id: 3, brand: 'Sony', model: 'WH-1000XM5', badge: 'active', state: 'active' }),
    item({ product_id: 4, brand: 'Dell', model: 'XPS 13', badge: 'expired', state: 'expired', days_remaining: -40, remaining_days: -40 }),
  ];
  const listMock = () =>
    jest.fn(async (params?: { state?: string }) =>
      params?.state && params.state !== 'all' ? LIST.filter((i) => i.badge === params.state) : LIST,
    );

  it('renders a select-<id> checkbox for each product', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: listMock() } });
    for (const id of [1, 2, 3, 4]) expect(await screen.findByTestId(`select-${id}`)).toBeTruthy();
  });

  it('Export with selected products pushes /export?ids=<selected ids>', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: listMock() } });
    fireEvent.press(await screen.findByTestId('select-1'));
    fireEvent.press(screen.getByTestId('select-3'));
    await flush();
    fireEvent.press(screen.getByText('Export'));
    expect(router.push).toHaveBeenCalledWith('/export?ids=1,3');
    expect(router.push).not.toHaveBeenCalledWith('/products/1');
    expect(router.push).not.toHaveBeenCalledWith('/products/3');
  });

  it('Export with nothing selected pushes all listed products', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: listMock() } });
    await screen.findByTestId('select-4');
    fireEvent.press(screen.getByText('Export'));
    expect(router.push).toHaveBeenCalledWith('/export?ids=1,2,3,4');
  });

  it('a deselected product is not exported (toggle off falls back to all filtered)', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: listMock() } });
    fireEvent.press(await screen.findByTestId('select-2'));
    fireEvent.press(screen.getByTestId('select-4'));
    await flush();
    fireEvent.press(screen.getByTestId('select-2'));
    await flush();
    fireEvent.press(screen.getByText('Export'));
    expect(router.push).toHaveBeenCalledWith('/export?ids=4');

    (router.push as jest.Mock).mockClear();
    fireEvent.press(screen.getByTestId('select-4'));
    await flush();
    fireEvent.press(screen.getByText('Export'));
    expect(router.push).toHaveBeenCalledWith('/export?ids=1,2,3,4');
  });

  it('Export with nothing selected uses the currently filtered list', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    const listProducts = listMock();
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('select-1');
    fireEvent.press(screen.getByTestId('filter-state-expired'));
    await waitFor(() => expect(listProducts).toHaveBeenCalledWith(expect.objectContaining({ state: 'expired' })));
    await waitFor(() => expect(screen.queryByTestId('select-1')).toBeNull());
    await flush();
    expect(screen.getByTestId('select-2')).toBeTruthy();
    fireEvent.press(screen.getByText('Export'));
    expect(router.push).toHaveBeenCalledWith('/export?ids=2,4');
  });
});

describe('ProductDetailsScreen Export', () => {
  it('Export exports the single product', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, {
      api: { getProduct: jest.fn(async () => details({ product_id: 7, brand: 'Sennheiser', model: 'HD-660S' })) },
    });
    fireEvent.press(await screen.findByText('Export'));
    expect(router.push).toHaveBeenCalledWith('/export?ids=7');
  });
});

describe('ExportScreen', () => {
  it('shows a summary from getProduct for every selected id', async () => {
    const ExportScreen = findExport('ExportScreen');
    const getProduct = getProductMock();
    renderWithProviders(<ExportScreen productIds={[3, 5]} />, { api: { getProduct } });
    expect((await screen.findAllByText(/Sony/)).length).toBeGreaterThan(0);
    expect((await screen.findAllByText(/Bosch/)).length).toBeGreaterThan(0);
    expect(getProduct).toHaveBeenCalledWith(3);
    expect(getProduct).toHaveBeenCalledWith(5);
    expect(screen.getAllByText(/WH-1000XM5/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Serie 6/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2029-03-15/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2028-03-15/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2026-08-31/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/2026-11-30/).length).toBeGreaterThan(0);
    expect(screen.getByText('PDF')).toBeTruthy();
    expect(screen.getByText('CSV')).toBeTruthy();
    expect(screen.getByText('Download')).toBeTruthy();
  });

  it('CSV + Download calls createExport with the ids and csv, then opens download_url', async () => {
    const ExportScreen = findExport('ExportScreen');
    const url = 'http://localhost:54321/storage/v1/object/sign/exports/u1/1766400000-abc.csv?token=t';
    const createExport = jest.fn(async () => ({ download_url: url, expires_at: '2026-12-23T10:00:00.000Z' }));
    renderWithProviders(<ExportScreen productIds={[3, 5]} />, { api: { getProduct: getProductMock(), createExport } });
    await screen.findAllByText(/Sony/);
    fireEvent.press(screen.getByText('CSV'));
    await flush();
    fireEvent.press(screen.getByText('Download'));
    await waitFor(() => expect(createExport).toHaveBeenCalledTimes(1));
    expect(createExport).toHaveBeenCalledWith(expect.objectContaining({ product_ids: [3, 5], format: 'csv' }));
    await waitFor(() => expect(openURL).toHaveBeenCalledWith(url));
  });

  it('PDF + Download calls createExport with pdf and opens download_url', async () => {
    const ExportScreen = findExport('ExportScreen');
    const url = 'http://localhost:54321/storage/v1/object/sign/exports/u1/1766400000-abc.pdf?token=t';
    const createExport = jest.fn(async () => ({ download_url: url, expires_at: '2026-12-23T10:00:00.000Z' }));
    renderWithProviders(<ExportScreen productIds={[5]} />, { api: { getProduct: getProductMock(), createExport } });
    await screen.findAllByText(/Bosch/);
    fireEvent.press(screen.getByText('CSV'));
    await flush();
    fireEvent.press(screen.getByText('PDF'));
    await flush();
    fireEvent.press(screen.getByText('Download'));
    await waitFor(() => expect(createExport).toHaveBeenCalledTimes(1));
    expect(createExport).toHaveBeenCalledWith(expect.objectContaining({ product_ids: [5], format: 'pdf' }));
    await waitFor(() => expect(openURL).toHaveBeenCalledWith(url));
  });

  it('EXPORT_EMPTY is shown inline as "Nothing to export" without GeneralErrorScreen', async () => {
    const ExportScreen = findExport('ExportScreen');
    const createExport = jest.fn(async () => {
      throw new ApiError('EXPORT_EMPTY', 'No products to export');
    });
    renderWithProviders(<ExportScreen productIds={[3]} />, { api: { getProduct: getProductMock(), createExport } });
    await screen.findAllByText(/Sony/);
    fireEvent.press(screen.getByText('CSV'));
    await flush();
    fireEvent.press(screen.getByText('Download'));
    expect(await screen.findByText('Nothing to export')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.getByText('Download')).toBeTruthy();
    expect(openURL).not.toHaveBeenCalled();
  });

  it('with no product ids shows "Nothing to export" and opens no URL', async () => {
    const ExportScreen = findExport('ExportScreen');
    const createExport = jest.fn(async () => {
      throw new ApiError('EXPORT_EMPTY', 'No products to export');
    });
    const getProduct = getProductMock();
    renderWithProviders(<ExportScreen productIds={[]} />, { api: { getProduct, createExport } });
    await flush();
    if (!screen.queryByText('Nothing to export')) {
      fireEvent.press(await screen.findByText('Download'));
    }
    expect(await screen.findByText('Nothing to export')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(getProduct).not.toHaveBeenCalled();
    expect(openURL).not.toHaveBeenCalled();
  });

  it('a general createExport error renders GeneralErrorScreen; Retry repeats the export', async () => {
    const ExportScreen = findExport('ExportScreen');
    const url = 'http://localhost:54321/storage/v1/object/sign/exports/u1/1766400000-abc.csv?token=t';
    const createExport = jest
      .fn()
      .mockRejectedValueOnce(new ApiError('STORAGE_ERROR', 'Storage failed'))
      .mockResolvedValue({ download_url: url, expires_at: '2026-12-23T10:00:00.000Z' });
    renderWithProviders(<ExportScreen productIds={[3, 5]} />, { api: { getProduct: getProductMock(), createExport } });
    await screen.findAllByText(/Sony/);
    fireEvent.press(screen.getByText('CSV'));
    await flush();
    fireEvent.press(screen.getByText('Download'));
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getByText('Back to Product list')).toBeTruthy();
    expect(screen.queryByText('Nothing to export')).toBeNull();
    expect(openURL).not.toHaveBeenCalled();
    fireEvent.press(screen.getByText('Retry'));
    await waitFor(() => expect(createExport).toHaveBeenCalledTimes(2));
    expect(createExport).toHaveBeenLastCalledWith(expect.objectContaining({ product_ids: [3, 5], format: 'csv' }));
    await waitFor(() => expect(openURL).toHaveBeenCalledWith(url));
  });

  it('a getProduct error renders GeneralErrorScreen', async () => {
    const ExportScreen = findExport('ExportScreen');
    const getProduct = jest.fn(async () => {
      throw new ApiError('PRODUCT_NOT_FOUND', 'Product not found');
    });
    renderWithProviders(<ExportScreen productIds={[99]} />, { api: { getProduct } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getByText('Back to Product list')).toBeTruthy();
    fireEvent.press(screen.getByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
  });
});

describe('/export route', () => {
  it('renders ExportScreen with ids parsed from the query string', async () => {
    useLocalSearchParams.mockImplementation(() => ({ ids: '3,5' }));
    useGlobalSearchParams.mockImplementation(() => ({ ids: '3,5' }));
    const ExportRoute = findRoute('/export');
    const getProduct = getProductMock();
    renderWithProviders(<ExportRoute />, { api: { getProduct } });
    expect((await screen.findAllByText(/Sony/)).length).toBeGreaterThan(0);
    expect((await screen.findAllByText(/Bosch/)).length).toBeGreaterThan(0);
    expect(getProduct).toHaveBeenCalledWith(3);
    expect(getProduct).toHaveBeenCalledWith(5);
    expect(screen.getByText('Download')).toBeTruthy();
  });

  it('route passes ids to createExport as numbers', async () => {
    useLocalSearchParams.mockImplementation(() => ({ ids: '5' }));
    useGlobalSearchParams.mockImplementation(() => ({ ids: '5' }));
    const ExportRoute = findRoute('/export');
    const createExport = jest.fn(async () => ({ download_url: 'http://x/e.pdf', expires_at: '2026-12-23T10:00:00.000Z' }));
    renderWithProviders(<ExportRoute />, { api: { getProduct: getProductMock(), createExport } });
    await screen.findAllByText(/Bosch/);
    fireEvent.press(screen.getByText('PDF'));
    await flush();
    fireEvent.press(screen.getByText('Download'));
    await waitFor(() => expect(createExport).toHaveBeenCalledWith(expect.objectContaining({ product_ids: [5], format: 'pdf' })));
  });
});
