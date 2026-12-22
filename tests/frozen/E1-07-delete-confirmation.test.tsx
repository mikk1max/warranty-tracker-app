import React from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productDetailsFixture } from '../../src/testing/fixtures';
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

const CONFIRM_TEXT = 'Are you sure? Deletes warranties, repairs and notification logs';
const getProduct = jest.fn(async (id: any) => productDetailsFixture({ product_id: Number(id), brand: 'Sennheiser', model: 'HD-660S' }));

beforeEach(() => {
  jest.clearAllMocks();
  useLocalSearchParams.mockImplementation(() => ({}));
  useGlobalSearchParams.mockImplementation(() => ({}));
});

describe('DeleteConfirmationScreen', () => {
  it('shows the confirmation text with Confirm delete and Cancel, without deleting yet', async () => {
    const DeleteConfirmationScreen = findExport('DeleteConfirmationScreen');
    const deleteProduct = jest.fn(async () => undefined);
    renderWithProviders(<DeleteConfirmationScreen productId={7} />, { api: { deleteProduct, getProduct } });
    expect(await screen.findByText(CONFIRM_TEXT)).toBeTruthy();
    expect(screen.getByText('Confirm delete')).toBeTruthy();
    expect(screen.getByText('Cancel')).toBeTruthy();
    await flush();
    expect(deleteProduct).not.toHaveBeenCalled();
  });

  it('Confirm delete deletes the product and replaces the route with the product list', async () => {
    const DeleteConfirmationScreen = findExport('DeleteConfirmationScreen');
    const deleteProduct = jest.fn(async (_id: any) => undefined);
    renderWithProviders(<DeleteConfirmationScreen productId={7} />, { api: { deleteProduct, getProduct } });
    fireEvent.press(await screen.findByText('Confirm delete'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(deleteProduct).toHaveBeenCalledTimes(1);
    expect(Number(deleteProduct.mock.calls[0][0])).toBe(7);
    expect(router.back).not.toHaveBeenCalled();
  });

  it('does not navigate before the delete request succeeds', async () => {
    const DeleteConfirmationScreen = findExport('DeleteConfirmationScreen');
    let resolve!: () => void;
    const deleteProduct = jest.fn(() => new Promise<void>((r) => (resolve = r)));
    renderWithProviders(<DeleteConfirmationScreen productId={7} />, { api: { deleteProduct, getProduct } });
    fireEvent.press(await screen.findByText('Confirm delete'));
    await waitFor(() => expect(deleteProduct).toHaveBeenCalledTimes(1));
    await flush();
    expect(router.replace).not.toHaveBeenCalled();
    await act(async () => resolve());
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
  });

  it('blocks a double Confirm delete while the request is pending', async () => {
    const DeleteConfirmationScreen = findExport('DeleteConfirmationScreen');
    let resolve!: () => void;
    const deleteProduct = jest.fn(() => new Promise<void>((r) => (resolve = r)));
    renderWithProviders(<DeleteConfirmationScreen productId={7} />, { api: { deleteProduct, getProduct } });
    fireEvent.press(await screen.findByText('Confirm delete'));
    await waitFor(() => expect(deleteProduct).toHaveBeenCalledTimes(1));
    const again = screen.queryByText('Confirm delete');
    if (again) fireEvent.press(again);
    await flush();
    await flush();
    expect(deleteProduct).toHaveBeenCalledTimes(1);
    await act(async () => resolve());
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(deleteProduct).toHaveBeenCalledTimes(1);
  });

  it('Cancel goes back without deleting', async () => {
    const DeleteConfirmationScreen = findExport('DeleteConfirmationScreen');
    const deleteProduct = jest.fn(async () => undefined);
    renderWithProviders(<DeleteConfirmationScreen productId={7} />, { api: { deleteProduct, getProduct } });
    fireEvent.press(await screen.findByText('Cancel'));
    await flush();
    expect(router.back).toHaveBeenCalled();
    expect(deleteProduct).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('PRODUCT_NOT_FOUND (foreign or missing product) renders GeneralErrorScreen; Back to Product list replaces with /', async () => {
    const DeleteConfirmationScreen = findExport('DeleteConfirmationScreen');
    const deleteProduct = jest.fn(async () => {
      throw new ApiError('PRODUCT_NOT_FOUND', 'Product not found');
    });
    renderWithProviders(<DeleteConfirmationScreen productId={999} />, { api: { deleteProduct, getProduct } });
    fireEvent.press(await screen.findByText('Confirm delete'));
    expect(await screen.findByText('Back to Product list')).toBeTruthy();
    expect(screen.getAllByText(/PRODUCT_NOT_FOUND/).length).toBeGreaterThan(0);
    expect(router.replace).not.toHaveBeenCalled();
    fireEvent.press(screen.getByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it.each(['TRANSACTION_FAILED', 'NETWORK_ERROR'])(
    '%s renders GeneralErrorScreen; Retry repeats the delete and then returns to the list',
    async (code) => {
      const DeleteConfirmationScreen = findExport('DeleteConfirmationScreen');
      const deleteProduct = jest
        .fn()
        .mockRejectedValueOnce(new ApiError(code, 'Request failed'))
        .mockResolvedValueOnce(undefined);
      renderWithProviders(<DeleteConfirmationScreen productId={7} />, { api: { deleteProduct, getProduct } });
      fireEvent.press(await screen.findByText('Confirm delete'));
      expect(await screen.findByText('Retry')).toBeTruthy();
      expect(screen.getAllByText(new RegExp(code)).length).toBeGreaterThan(0);
      expect(router.replace).not.toHaveBeenCalled();
      fireEvent.press(screen.getByText('Retry'));
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
      expect(deleteProduct).toHaveBeenCalledTimes(2);
      expect(Number(deleteProduct.mock.calls[1][0])).toBe(7);
    },
  );
});

describe('route /products/[id]/delete', () => {
  it('passes the id param to DeleteConfirmationScreen', async () => {
    useLocalSearchParams.mockImplementation(() => ({ id: '42' }));
    useGlobalSearchParams.mockImplementation(() => ({ id: '42' }));
    const Route = findRoute('/products/[id]/delete');
    const deleteProduct = jest.fn(async (_id: any) => undefined);
    renderWithProviders(<Route />, { api: { deleteProduct, getProduct } });
    expect(await screen.findByText(CONFIRM_TEXT)).toBeTruthy();
    fireEvent.press(screen.getByText('Confirm delete'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(Number(deleteProduct.mock.calls[0][0])).toBe(42);
  });
});
