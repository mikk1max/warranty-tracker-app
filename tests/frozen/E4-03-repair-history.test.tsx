import React from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import * as fixtures from '../../src/testing/fixtures';
import { ApiError, type ProductDetails, type Repair } from '../../src/api/types';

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

function textOf(node: any): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  const children = node.children ?? [];
  return children.map(textOf).join(' ');
}

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const repairFixture = (overrides: Partial<Repair> = {}): Repair => (fixtures as any).repairFixture(overrides);

const details = (overrides: Partial<ProductDetails> = {}) =>
  fixtures.productDetailsFixture({
    product_id: 7,
    brand: 'Sennheiser',
    model: 'HD-660S',
    purchase_date: '2026-03-15',
    ...overrides,
  });

const REPAIRS: Repair[] = [
  { repair_id: 12, repair_date: '2026-11-30', description: 'Replaced ear pads', cost: 120.5, service_center: 'Audio Fix Warsaw', created_at: '2026-11-30T10:00:00Z' },
  { repair_id: 9, repair_date: '2026-08-01', description: 'Cable swap', cost: 0, service_center: null, created_at: '2026-08-01T10:00:00Z' },
  { repair_id: 4, repair_date: '2026-04-02', description: 'Driver rattle', cost: null, service_center: 'Sennheiser Service', created_at: '2026-04-02T10:00:00Z' },
];

beforeEach(() => {
  jest.clearAllMocks();
  useLocalSearchParams.mockImplementation(() => ({}));
  useGlobalSearchParams.mockImplementation(() => ({}));
});

describe('repairFixture', () => {
  it('is exported from src/testing/fixtures and returns a repair with overrides applied', () => {
    expect(typeof (fixtures as any).repairFixture).toBe('function');
    const r = repairFixture({ repair_id: 3, cost: 99.99, service_center: null });
    expect(r).toMatchObject({ repair_id: 3, cost: 99.99, service_center: null });
    expect(r.repair_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(r).toHaveProperty('description');
    expect(r).toHaveProperty('created_at');
  });
});

describe('ProductDetailsScreen repair entry points', () => {
  it('Go to Repair History navigates to /products/<id>/repairs', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, { api: { getProduct: jest.fn(async () => details()) } });
    fireEvent.press(await screen.findByText('Go to Repair History'));
    expect(router.push).toHaveBeenCalledWith('/products/7/repairs');
  });

  it('shows the last service date from last_service_date', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, {
      api: { getProduct: jest.fn(async () => details({ last_service_date: '2026-11-30' })) },
    });
    const el = await screen.findByTestId('last-service-date');
    expect(textOf(el)).toContain('2026-11-30');
  });

  it('without repairs (last_service_date null) does not print null or a date in last-service-date', async () => {
    const ProductDetailsScreen = findExport('ProductDetailsScreen');
    renderWithProviders(<ProductDetailsScreen productId={7} />, {
      api: { getProduct: jest.fn(async () => details({ last_service_date: null })) },
    });
    expect(await screen.findByText('Go to Repair History')).toBeTruthy();
    const el = screen.queryByTestId('last-service-date');
    if (el) {
      const t = textOf(el);
      expect(t).not.toMatch(/\bnull\b|\bundefined\b|NaN|\d{4}-\d{2}-\d{2}/);
    }
    expect(screen.queryByText(/\bnull\b/)).toBeNull();
    expect(screen.queryByText(/\bundefined\b/)).toBeNull();
  });
});

describe('RepairHistoryScreen', () => {
  async function renderHistory(items: Repair[] = REPAIRS) {
    const RepairHistoryScreen = findExport('RepairHistoryScreen');
    const listRepairs = jest.fn(async (_id: number) => items);
    renderWithProviders(<RepairHistoryScreen productId={7} />, { api: { listRepairs } });
    await waitFor(() => expect(listRepairs).toHaveBeenCalled());
    return listRepairs;
  }

  it('loads repairs for the product id and shows date, cost, description and service center', async () => {
    const listRepairs = await renderHistory();
    expect(Number((listRepairs.mock.calls[0] as any[])[0])).toBe(7);
    expect((await screen.findAllByText(/Replaced ear pads/)).length).toBeGreaterThan(0);
    const all = textOf(screen.toJSON());
    for (const s of ['2026-11-30', 'Replaced ear pads', '120.5', 'Audio Fix Warsaw', '2026-08-01', 'Cable swap', '2026-04-02', 'Driver rattle', 'Sennheiser Service']) {
      expect(all).toContain(s);
    }
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('lists the newest repair first (keeps the order returned by list_repairs)', async () => {
    await renderHistory();
    await screen.findAllByText(/Driver rattle/);
    const all = textOf(screen.toJSON());
    const a = all.indexOf('Replaced ear pads');
    const b = all.indexOf('Cable swap');
    const c = all.indexOf('Driver rattle');
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(b);
    expect(b).toBeLessThan(c);
  });

  it('renders null cost, description and service center without printing null', async () => {
    await renderHistory([
      repairFixture({ repair_id: 5, repair_date: '2024-02-29', description: null, cost: null, service_center: null }),
    ]);
    expect((await screen.findAllByText(/2024-02-29/)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\bnull\b/)).toBeNull();
    expect(screen.queryByText(/\bundefined\b/)).toBeNull();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('Add Repair navigates to /products/<id>/repairs/new', async () => {
    await renderHistory();
    fireEvent.press(await screen.findByText('Add Repair'));
    expect(router.push).toHaveBeenCalledWith('/products/7/repairs/new');
  });

  it('an empty history still offers Add Repair and no error', async () => {
    await renderHistory([]);
    fireEvent.press(await screen.findByText('Add Repair'));
    expect(router.push).toHaveBeenCalledWith('/products/7/repairs/new');
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.queryByText(/\bnull\b|\bundefined\b/)).toBeNull();
  });

  it('PRODUCT_NOT_FOUND (foreign or missing product) renders GeneralErrorScreen', async () => {
    const RepairHistoryScreen = findExport('RepairHistoryScreen');
    const listRepairs = jest.fn(async () => {
      throw new ApiError('PRODUCT_NOT_FOUND', 'Product not found');
    });
    renderWithProviders(<RepairHistoryScreen productId={999} />, { api: { listRepairs } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getAllByText(/PRODUCT_NOT_FOUND/).length).toBeGreaterThan(0);
    fireEvent.press(screen.getByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it('DB_ERROR renders GeneralErrorScreen; Retry repeats the request and shows the list', async () => {
    const RepairHistoryScreen = findExport('RepairHistoryScreen');
    const listRepairs = jest
      .fn()
      .mockRejectedValueOnce(new ApiError('DB_ERROR', 'Database error'))
      .mockResolvedValue(REPAIRS);
    renderWithProviders(<RepairHistoryScreen productId={7} />, { api: { listRepairs } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getAllByText(/DB_ERROR/).length).toBeGreaterThan(0);
    const before = listRepairs.mock.calls.length;
    fireEvent.press(screen.getByText('Retry'));
    expect((await screen.findAllByText(/Replaced ear pads/)).length).toBeGreaterThan(0);
    expect(listRepairs.mock.calls.length).toBeGreaterThan(before);
    expect(screen.queryByText('Retry')).toBeNull();
  });
});

describe('routes', () => {
  it('/products/[id]/repairs renders RepairHistoryScreen for the id param', async () => {
    useLocalSearchParams.mockImplementation(() => ({ id: '7' }));
    useGlobalSearchParams.mockImplementation(() => ({ id: '7' }));
    const Route = findRoute('/products/[id]/repairs');
    const listRepairs = jest.fn(async (_id: number) => REPAIRS);
    renderWithProviders(<Route />, { api: { listRepairs } });
    await waitFor(() => expect(listRepairs).toHaveBeenCalled());
    expect(Number((listRepairs.mock.calls[0] as any[])[0])).toBe(7);
    expect((await screen.findAllByText(/Replaced ear pads/)).length).toBeGreaterThan(0);
    fireEvent.press(screen.getByText('Add Repair'));
    expect(router.push).toHaveBeenCalledWith('/products/7/repairs/new');
  });

  it('/products/[id]/repairs/new renders AddRepairFormScreen and submits for the id param', async () => {
    useLocalSearchParams.mockImplementation(() => ({ id: '7' }));
    useGlobalSearchParams.mockImplementation(() => ({ id: '7' }));
    const Route = findRoute('/products/[id]/repairs/new');
    const createRepair = jest.fn(async (_id: number, _input: any) => ({ repair_id: 31 }));
    renderWithProviders(<Route />, { api: { createRepair, listRepairs: jest.fn(async () => []), getProduct: jest.fn(async () => details()) } });
    fireEvent.changeText(screen.getByLabelText('Repair date'), '2026-12-01');
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    await flush();
    expect(createRepair).toHaveBeenCalledTimes(1);
    expect(Number((createRepair.mock.calls[0] as any[])[0])).toBe(7);
    expect(createRepair.mock.calls[0][1]).toMatchObject({ repair_date: '2026-12-01' });
  });
});
