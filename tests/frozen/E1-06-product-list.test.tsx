import React from 'react';
import { fireEvent, screen, waitFor, act } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productListItemFixture } from '../../src/testing/fixtures';
import { ApiError } from '../../src/api/types';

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

const { router } = jest.requireMock('expo-router');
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const items = () => [
  productListItemFixture({ product_id: 7, brand: 'Sennheiser', model: 'HD-660S' }),
  productListItemFixture({ product_id: 12, brand: 'Dyson', model: 'V15-Detect' }),
];

beforeEach(() => {
  jest.clearAllMocks();
});

describe('fixtures', () => {
  it('productListItemFixture returns a list item with overrides applied', () => {
    const item = productListItemFixture({ product_id: 99, brand: 'Acme' });
    expect(item).toMatchObject({ product_id: 99, brand: 'Acme' });
    expect(typeof item.model).toBe('string');
    expect(item.purchase_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const plain = productListItemFixture();
    expect(typeof plain.product_id).toBe('number');
    expect(typeof plain.brand).toBe('string');
  });
});

describe('ProductListScreen', () => {
  it('renders every product with brand and model', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    const listProducts = jest.fn(async () => items());
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    expect((await screen.findAllByText(/Sennheiser/)).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/HD-660S/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Dyson/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/V15-Detect/).length).toBeGreaterThan(0);
    expect(listProducts).toHaveBeenCalled();
    expect(screen.queryByText('No products yet')).toBeNull();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('shows "No products yet" when the list is empty', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => []) } });
    expect(await screen.findByText('No products yet')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('while loading shows neither the empty state nor an error, then renders the products', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    const d = deferred<any[]>();
    const listProducts = jest.fn(() => d.promise);
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await waitFor(() => expect(listProducts).toHaveBeenCalled());
    expect(screen.queryByText('No products yet')).toBeNull();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.queryByText(/Sennheiser/)).toBeNull();
    await act(async () => {
      d.resolve(items());
    });
    expect((await screen.findAllByText(/Sennheiser/)).length).toBeGreaterThan(0);
  });

  it('pressing a product opens its details', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => items()) } });
    const [label] = await screen.findAllByText(/V15-Detect/);
    fireEvent.press(label);
    expect(router.push).toHaveBeenCalledWith('/products/12');
    expect(router.push).not.toHaveBeenCalledWith('/products/7');
  });

  it('Add Product navigates to /products/new when there are products', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => items()) } });
    await screen.findAllByText(/Sennheiser/);
    fireEvent.press(screen.getByText('Add Product'));
    expect(router.push).toHaveBeenCalledWith('/products/new');
  });

  it('Add Product is available in the empty state', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => []) } });
    await screen.findByText('No products yet');
    fireEvent.press(screen.getByText('Add Product'));
    expect(router.push).toHaveBeenCalledWith('/products/new');
  });

  it('a network error renders GeneralErrorScreen; Retry repeats the request and shows the products', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    const listProducts = jest
      .fn()
      .mockRejectedValueOnce(new ApiError('NETWORK_ERROR', 'Network request failed'))
      .mockResolvedValue(items());
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getByText('Back to Product list')).toBeTruthy();
    expect(screen.getAllByText(/NETWORK_ERROR/).length).toBeGreaterThan(0);
    expect(screen.queryByText('No products yet')).toBeNull();
    const callsBefore = listProducts.mock.calls.length;
    fireEvent.press(screen.getByText('Retry'));
    expect((await screen.findAllByText(/Sennheiser/)).length).toBeGreaterThan(0);
    expect(listProducts.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('a 5xx error renders GeneralErrorScreen with its code', async () => {
    const ProductListScreen = findExport('ProductListScreen');
    const listProducts = jest.fn(async () => {
      throw new ApiError('INTERNAL_ERROR', 'Internal error');
    });
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getAllByText(/INTERNAL_ERROR/).length).toBeGreaterThan(0);
    fireEvent.press(screen.getByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
  });
});

describe('route /', () => {
  it('renders ProductListScreen', async () => {
    const Route = findRoute('/');
    renderWithProviders(<Route />, { api: { listProducts: jest.fn(async () => items()) } });
    expect((await screen.findAllByText(/Sennheiser/)).length).toBeGreaterThan(0);
    expect(screen.getByText('Add Product')).toBeTruthy();
  });
});
