import React from 'react';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productListItemFixture } from '../../src/testing/fixtures';
import { ProductListScreen } from '../../src/screens/ProductListScreen';
import { createApiClient } from '../../src/api/client';
import type { SupabaseLike } from '../../src/api/supabaseLike';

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

const { router } = jest.requireMock('expo-router');

function textOf(node: any): string {
  if (node == null) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return (node.children ?? []).map(textOf).join('');
}

function tidText(testID: string): string {
  return textOf(screen.getByTestId(testID)).replace(/\s+/g, ' ').trim();
}

function lastParams(mock: jest.Mock): any {
  const calls = mock.mock.calls;
  return (calls[calls.length - 1] ?? [])[0] ?? {};
}

const items = () => [
  productListItemFixture({
    product_id: 7,
    brand: 'Sennheiser',
    model: 'HD-660S',
    nearest_expiry_date: '2027-01-15',
    days_remaining: 214,
    badge: 'active',
  }),
  productListItemFixture({
    product_id: 12,
    brand: 'Dyson',
    model: 'V15-Detect',
    nearest_expiry_date: '2026-06-15',
    days_remaining: 0,
    badge: 'expiring_soon',
  }),
  productListItemFixture({
    product_id: 15,
    brand: 'Bosch',
    model: 'S4',
    nearest_expiry_date: '2026-07-15',
    days_remaining: 30,
    badge: 'expiring_soon',
  }),
  productListItemFixture({
    product_id: 21,
    brand: 'Philips',
    model: 'HX-9',
    nearest_expiry_date: '2026-02-28',
    days_remaining: -107,
    badge: 'expired',
  }),
];

beforeEach(() => {
  jest.clearAllMocks();
});

describe('productListItemFixture (E2 fields)', () => {
  it('has nearest_expiry_date, days_remaining and badge by default', () => {
    const item = productListItemFixture();
    expect(item.nearest_expiry_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(typeof item.days_remaining).toBe('number');
    expect(['active', 'expiring_soon', 'expired']).toContain(item.badge);
    expect(typeof item.product_id).toBe('number');
    expect(typeof item.brand).toBe('string');
    expect(typeof item.model).toBe('string');
  });

  it('applies overrides of the E2 fields', () => {
    const item = productListItemFixture({ product_id: 3, nearest_expiry_date: '2026-03-01', days_remaining: -5, badge: 'expired' });
    expect(item).toMatchObject({ product_id: 3, nearest_expiry_date: '2026-03-01', days_remaining: -5, badge: 'expired' });
  });
});

describe('createApiClient.listProducts (E2 fields)', () => {
  it('returns nearest_expiry_date, days_remaining and badge from list_products and passes the params', async () => {
    const rpc = jest.fn(async (_name: string, _args?: any) => ({
      data: {
        ok: true,
        items: [
          { product_id: 4, brand: 'Acme', model: 'X-1', purchase_date: '2025-01-10', nearest_expiry_date: '2026-06-20', days_remaining: 5, badge: 'expiring_soon' },
          { product_id: 9, brand: 'Bosch', model: 'S4', purchase_date: '2024-01-10', nearest_expiry_date: '2026-01-10', days_remaining: -156, badge: 'expired' },
        ],
      },
      error: null,
      status: 200,
    }));
    const fn = jest.fn(async () => ({ data: null, error: null }));
    const supabase = {
      rpc,
      functions: { invoke: fn },
      storage: { from: jest.fn(() => ({ upload: fn, createSignedUrl: fn, remove: fn })) },
      auth: { getSession: jest.fn(async () => ({ data: { session: { user: { id: 'u-1' } } }, error: null })) },
    } as unknown as SupabaseLike;
    const api = createApiClient({ supabase });

    const result = await api.listProducts({ state: 'expiring_soon', q: 'acme', sort: 'purchase_date' });

    expect(rpc).toHaveBeenCalledWith(
      'list_products',
      expect.objectContaining({ p_state: 'expiring_soon', p_q: 'acme', p_sort: 'purchase_date' }),
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ product_id: 4, nearest_expiry_date: '2026-06-20', days_remaining: 5, badge: 'expiring_soon' });
    expect(result[1]).toMatchObject({ product_id: 9, nearest_expiry_date: '2026-01-10', days_remaining: -156, badge: 'expired' });
  });
});

describe('ProductListScreen: badge and days remaining', () => {
  it('shows badge-<id> with Active / Expiring soon / Expired', async () => {
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => items()) } });
    await screen.findByTestId('badge-7');
    expect(tidText('badge-7')).toBe('Active');
    expect(tidText('badge-12')).toBe('Expiring soon');
    expect(tidText('badge-15')).toBe('Expiring soon');
    expect(tidText('badge-21')).toBe('Expired');
  });

  it('shows days-remaining-<id> as "<N> days remaining" or "Expired <N> days ago"', async () => {
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => items()) } });
    await screen.findByTestId('days-remaining-7');
    expect(tidText('days-remaining-7')).toBe('214 days remaining');
    expect(tidText('days-remaining-12')).toBe('0 days remaining');
    expect(tidText('days-remaining-15')).toBe('30 days remaining');
    expect(tidText('days-remaining-21')).toBe('Expired 107 days ago');
  });

  it('boundary values: 1 day remaining and expired yesterday', async () => {
    const listProducts = jest.fn(async () => [
      productListItemFixture({ product_id: 31, brand: 'Acme', model: 'A', nearest_expiry_date: '2026-06-16', days_remaining: 1, badge: 'expiring_soon' }),
      productListItemFixture({ product_id: 32, brand: 'Acme', model: 'B', nearest_expiry_date: '2026-06-14', days_remaining: -1, badge: 'expired' }),
      productListItemFixture({ product_id: 33, brand: 'Acme', model: 'C', nearest_expiry_date: '2026-07-16', days_remaining: 31, badge: 'active' }),
    ]);
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-31');
    expect(tidText('badge-31')).toBe('Expiring soon');
    expect(tidText('days-remaining-31')).toMatch(/^1 days? remaining$/);
    expect(tidText('badge-32')).toBe('Expired');
    expect(tidText('days-remaining-32')).toMatch(/^Expired 1 days? ago$/);
    expect(tidText('badge-33')).toBe('Active');
    expect(tidText('days-remaining-33')).toBe('31 days remaining');
  });

  it('pressing a product still opens its details', async () => {
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => items()) } });
    const [label] = await screen.findAllByText(/V15-Detect/);
    fireEvent.press(label);
    expect(router.push).toHaveBeenCalledWith('/products/12');
  });
});

describe('ProductListScreen: filter, search and sort', () => {
  it('first load requests all states sorted by nearest expiry (explicitly or by default)', async () => {
    const listProducts = jest.fn(async (_p?: any) => items());
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    const p = listProducts.mock.calls[0]?.[0] ?? {};
    expect([undefined, 'all']).toContain(p.state);
    expect([undefined, 'nearest_expiry']).toContain(p.sort);
    expect([undefined, null, '']).toContain(p.q);
  });

  it('renders the filter-state-* and sort-* controls and the "Search" field', async () => {
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => items()) } });
    await screen.findByTestId('badge-7');
    for (const s of ['all', 'active', 'expiring_soon', 'expired']) {
      expect(screen.getByTestId(`filter-state-${s}`)).toBeTruthy();
    }
    for (const s of ['nearest_expiry', 'purchase_date', 'brand']) {
      expect(screen.getByTestId(`sort-${s}`)).toBeTruthy();
    }
    expect(screen.getByLabelText('Search')).toBeTruthy();
  });

  it.each(['active', 'expiring_soon', 'expired'] as const)('filter-state-%s calls listProducts with state', async (state) => {
    const listProducts = jest.fn(async (_p?: any) => items());
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    fireEvent.press(screen.getByTestId(`filter-state-${state}`));
    await waitFor(() => expect(listProducts).toHaveBeenCalledWith(expect.objectContaining({ state })));
  });

  it.each(['purchase_date', 'brand', 'nearest_expiry'] as const)('sort-%s calls listProducts with sort', async (sort) => {
    const listProducts = jest.fn(async (_p?: any) => items());
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    if (sort === 'nearest_expiry') {
      fireEvent.press(screen.getByTestId('sort-brand'));
      await waitFor(() => expect(listProducts).toHaveBeenCalledWith(expect.objectContaining({ sort: 'brand' })));
    }
    fireEvent.press(screen.getByTestId(`sort-${sort}`));
    await waitFor(() => expect(lastParams(listProducts)).toMatchObject({ sort }));
  });

  it('renders the items returned for the selected filter', async () => {
    const listProducts = jest.fn(async (p?: any) =>
      p?.state === 'expired' ? items().filter((i) => i.badge === 'expired') : items(),
    );
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    fireEvent.press(screen.getByTestId('filter-state-expired'));
    await waitFor(() => expect(screen.queryByTestId('badge-7')).toBeNull());
    expect(tidText('badge-21')).toBe('Expired');
    expect(screen.queryByTestId('badge-12')).toBeNull();
  });

  it('typing in "Search" calls listProducts with q', async () => {
    const listProducts = jest.fn(async (p?: any) =>
      p?.q ? items().filter((i) => i.brand.toLowerCase().includes(String(p.q).toLowerCase())) : items(),
    );
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    fireEvent.changeText(screen.getByLabelText('Search'), 'dyson');
    await waitFor(() => expect(listProducts).toHaveBeenCalledWith(expect.objectContaining({ q: 'dyson' })), { timeout: 3000 });
    await waitFor(() => expect(screen.queryByTestId('badge-7')).toBeNull(), { timeout: 3000 });
    expect(screen.getByTestId('badge-12')).toBeTruthy();
  });

  it('clearing "Search" requests the list without a search phrase', async () => {
    const listProducts = jest.fn(async (p?: any) =>
      p?.q ? items().filter((i) => i.brand.toLowerCase().includes(String(p.q).toLowerCase())) : items(),
    );
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    fireEvent.changeText(screen.getByLabelText('Search'), 'dyson');
    await waitFor(() => expect(screen.queryByTestId('badge-7')).toBeNull(), { timeout: 3000 });
    fireEvent.changeText(screen.getByLabelText('Search'), '');
    expect(await screen.findByTestId('badge-7', {}, { timeout: 3000 })).toBeTruthy();
    for (const [params] of listProducts.mock.calls) {
      expect(['dyson', undefined, null, '']).toContain((params ?? {}).q);
    }
  });

  it('filter, sort and search combine in one request', async () => {
    const listProducts = jest.fn(async (_p?: any) => items());
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    fireEvent.press(screen.getByTestId('filter-state-active'));
    await waitFor(() => expect(listProducts).toHaveBeenCalledWith(expect.objectContaining({ state: 'active' })));
    fireEvent.press(screen.getByTestId('sort-brand'));
    await waitFor(() => expect(listProducts).toHaveBeenCalledWith(expect.objectContaining({ state: 'active', sort: 'brand' })));
    fireEvent.changeText(screen.getByLabelText('Search'), 'senn');
    await waitFor(
      () => expect(listProducts).toHaveBeenCalledWith(expect.objectContaining({ state: 'active', sort: 'brand', q: 'senn' })),
      { timeout: 3000 },
    );
  });

  it('filter controls stay available when a filter returns no products', async () => {
    const listProducts = jest.fn(async (p?: any) => (p?.state === 'expired' ? [] : items()));
    renderWithProviders(<ProductListScreen />, { api: { listProducts } });
    await screen.findByTestId('badge-7');
    fireEvent.press(screen.getByTestId('filter-state-expired'));
    await waitFor(() => expect(screen.queryByTestId('badge-7')).toBeNull());
    expect(screen.getByTestId('filter-state-all')).toBeTruthy();
    expect(screen.getByLabelText('Search')).toBeTruthy();
    expect(screen.getByText('Add Product')).toBeTruthy();
    fireEvent.press(screen.getByTestId('filter-state-all'));
    expect(await screen.findByTestId('badge-7')).toBeTruthy();
  });
});
