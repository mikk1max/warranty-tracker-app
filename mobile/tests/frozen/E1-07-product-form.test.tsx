import React from 'react';
import { ActionSheetIOS, Alert } from 'react-native';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import * as ImagePicker from 'expo-image-picker';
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

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const ASSET_URI = 'file:///var/mobile/Containers/Data/tmp/receipt-123.jpg';
const ASSET = { uri: ASSET_URI, width: 800, height: 1200, fileName: 'receipt-123.jpg', mimeType: 'image/jpeg', type: 'image' };
const PICK_TEXT = /photo|receipt|gallery|library|camera|image|picture/i;
const PICK_OPTION = /library|gallery|photos|choose/i;

const picker = ImagePicker as unknown as {
  launchImageLibraryAsync: jest.Mock;
  launchCameraAsync: jest.Mock;
};

function pickerCalls(): any[][] {
  return [...picker.launchImageLibraryAsync.mock.calls, ...picker.launchCameraAsync.mock.calls];
}

async function pickReceipt() {
  jest.spyOn(Alert, 'alert').mockImplementation((_title: any, _msg?: any, buttons?: any[]) => {
    const list = buttons ?? [];
    const b = list.find((x) => PICK_OPTION.test(x?.text ?? '')) ?? list.find((x) => x?.style !== 'cancel');
    b?.onPress?.();
  });
  if (ActionSheetIOS && typeof ActionSheetIOS.showActionSheetWithOptions === 'function') {
    jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation((opts: any, cb: any) => {
      const i = (opts.options as any[]).findIndex((o) => PICK_OPTION.test(String(o)));
      cb(i >= 0 ? i : 0);
    });
  }
  const candidates = screen
    .queryAllByText(PICK_TEXT)
    .filter((el) => !/scan receipt/i.test(String([].concat(el.props.children ?? []).join(''))));
  for (const el of candidates) {
    fireEvent.press(el);
    await flush();
    if (pickerCalls().length > 0) break;
  }
  await waitFor(() => expect(pickerCalls().length).toBeGreaterThan(0));
  await screen.findByTestId('receipt-preview');
}

function fill(values: Record<string, string>) {
  for (const [label, value] of Object.entries(values)) {
    fireEvent.changeText(screen.getByLabelText(label), value);
  }
}

const VALID = {
  Brand: 'Sennheiser',
  Model: 'HD-660S',
  'Serial number': 'SN-778899',
  Store: 'MediaMarkt',
  'Purchase date': '2026-03-15',
};

const details = (overrides: Partial<ProductDetails> = {}) =>
  productDetailsFixture({
    product_id: 7,
    brand: 'Sennheiser',
    model: 'HD-660S',
    serial_number: 'SN-778899',
    store_name: 'MediaMarkt',
    purchase_date: '2026-03-15',
    receipt_url: 'http://localhost:3000/files/receipts/abc.jpg?exp=1800000000&sig=deadbeef',
    ...overrides,
  });

const updated = (d: ProductDetails) => ({ product: d, warranties: [] as unknown[] });

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  useLocalSearchParams.mockImplementation(() => ({}));
  useGlobalSearchParams.mockImplementation(() => ({}));
  picker.launchImageLibraryAsync.mockImplementation(async () => ({ canceled: false, assets: [ASSET] }));
  picker.launchCameraAsync.mockImplementation(async () => ({ canceled: false, assets: [ASSET] }));
});

describe('ProductFormScreen (add)', () => {
  it('renders labelled fields for brand, model, serial number, store and purchase date with Submit and Cancel', () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    renderWithProviders(<ProductFormScreen mode="add" />, { api: {} });
    for (const label of ['Brand', 'Model', 'Serial number', 'Store', 'Purchase date']) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    expect(screen.getByText('Submit')).toBeTruthy();
    expect(screen.getByText('Cancel')).toBeTruthy();
  });

  it('picks a receipt with expo-image-picker (images, quality 0.8) and shows its preview', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    renderWithProviders(<ProductFormScreen mode="add" />, { api: {} });
    await pickReceipt();
    const opts = pickerCalls()[0][0];
    expect(opts).toMatchObject({ quality: 0.8 });
    expect(opts.mediaTypes).toEqual(expect.arrayContaining(['images']));
    expect(collectUris(screen.getByTestId('receipt-preview'))).toContain(ASSET_URI);
  });

  it('a cancelled picker does not attach a receipt preview', async () => {
    picker.launchImageLibraryAsync.mockImplementation(async () => ({ canceled: true, assets: null }));
    picker.launchCameraAsync.mockImplementation(async () => ({ canceled: true, assets: null }));
    const ProductFormScreen = findExport('ProductFormScreen');
    renderWithProviders(<ProductFormScreen mode="add" />, { api: {} });
    jest.spyOn(Alert, 'alert').mockImplementation((_t: any, _m?: any, buttons?: any[]) => {
      const list = buttons ?? [];
      (list.find((x) => PICK_OPTION.test(x?.text ?? '')) ?? list.find((x) => x?.style !== 'cancel'))?.onPress?.();
    });
    const candidates = screen
      .queryAllByText(PICK_TEXT)
      .filter((el) => !/scan receipt/i.test(String([].concat(el.props.children ?? []).join(''))));
    for (const el of candidates) {
      fireEvent.press(el);
      await flush();
      if (pickerCalls().length > 0) break;
    }
    expect(pickerCalls().length).toBeGreaterThan(0);
    expect(screen.queryByTestId('receipt-preview')).toBeNull();
  });

  it('Submit sends the product with the receipt file and replaces the route with product details', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 55 }));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill(VALID);
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/55'));
    expect(createProduct).toHaveBeenCalledTimes(1);
    const input = createProduct.mock.calls[0][0];
    expect(input).toMatchObject({
      brand: 'Sennheiser',
      model: 'HD-660S',
      serial_number: 'SN-778899',
      store_name: 'MediaMarkt',
      purchase_date: '2026-03-15',
    });
    expect(input.receipt).toMatchObject({ uri: ASSET_URI, type: 'image/jpeg' });
    expect(typeof input.receipt.name).toBe('string');
    expect(input.receipt.name.length).toBeGreaterThan(0);
    expect(input).not.toHaveProperty('draft_id', expect.anything());
    expect(router.back).not.toHaveBeenCalled();
  });

  it('accepts a leap day purchase date (2024-02-29)', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 56 }));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill({ ...VALID, 'Purchase date': '2024-02-29' });
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/56'));
    expect(createProduct.mock.calls[0][0]).toMatchObject({ purchase_date: '2024-02-29' });
  });

  it.each(['2025-02-29', '2026-13-01', '2026-04-31', '15-03-2026', '2026-3-5', 'yesterday'])(
    'rejects purchase date %s on the client without calling the API',
    async (date) => {
      const ProductFormScreen = findExport('ProductFormScreen');
      const createProduct = jest.fn(async (_input: any) => ({ product_id: 57 }));
      renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
      fill({ ...VALID, 'Purchase date': date });
      await pickReceipt();
      fireEvent.press(screen.getByText('Submit'));
      await flush();
      await flush();
      expect(createProduct).not.toHaveBeenCalled();
      expect(router.replace).not.toHaveBeenCalled();
      expect(screen.queryByText('Retry')).toBeNull();
      expect(screen.getByText('Submit')).toBeTruthy();
    },
  );

  it('shows VALIDATION_ERROR field messages inline (no General Error Screen) and allows resubmitting', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest
      .fn()
      .mockRejectedValueOnce(
        new ApiError('VALIDATION_ERROR', 'Invalid input', [
          { field: 'purchase_date', message: 'Purchase date must not be in the future' },
          { field: 'brand', message: 'Brand must be at most 255 characters' },
        ]),
      )
      .mockResolvedValueOnce({ product_id: 58 });
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill(VALID);
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Purchase date must not be in the future')).toBeTruthy();
    expect(screen.getByText('Brand must be at most 255 characters')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.queryByText('Back to Product list')).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser');

    fill({ 'Purchase date': '2026-03-14' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/58'));
    expect(createProduct).toHaveBeenCalledTimes(2);
    expect(createProduct.mock.calls[1][0]).toMatchObject({ purchase_date: '2026-03-14' });
  });

  it('shows a receipt VALIDATION_ERROR inline', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async () => {
      throw new ApiError('VALIDATION_ERROR', 'Invalid input', [
        { field: 'receipt', message: 'Receipt must be a JPG, PNG or HEIC image up to 10 MB' },
      ]);
    });
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill(VALID);
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Receipt must be a JPG, PNG or HEIC image up to 10 MB')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('blocks double submit: two presses while the request is pending send one request', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    let resolve!: (v: { product_id: number }) => void;
    const createProduct = jest.fn(() => new Promise<{ product_id: number }>((r) => (resolve = r)));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill(VALID);
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(createProduct).toHaveBeenCalledTimes(1));
    const again = screen.queryByText('Submit');
    if (again) fireEvent.press(again);
    await flush();
    await flush();
    expect(createProduct).toHaveBeenCalledTimes(1);
    await act(async () => resolve({ product_id: 59 }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/59'));
    expect(createProduct).toHaveBeenCalledTimes(1);
  });

  it.each(['UPLOAD_FAILED', 'TRANSACTION_FAILED', 'NETWORK_ERROR'])(
    '%s renders GeneralErrorScreen; Retry repeats the request and navigates to details',
    async (code) => {
      const ProductFormScreen = findExport('ProductFormScreen');
      const createProduct = jest
        .fn()
        .mockRejectedValueOnce(new ApiError(code, 'Request failed'))
        .mockResolvedValueOnce({ product_id: 60 });
      renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
      fill(VALID);
      await pickReceipt();
      fireEvent.press(screen.getByText('Submit'));
      expect(await screen.findByText('Retry')).toBeTruthy();
      expect(screen.getAllByText(new RegExp(code)).length).toBeGreaterThan(0);
      expect(screen.getByText('Back to Product list')).toBeTruthy();
      fireEvent.press(screen.getByText('Retry'));
      await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/60'));
      expect(createProduct).toHaveBeenCalledTimes(2);
      expect(createProduct.mock.calls[1][0]).toMatchObject({ brand: 'Sennheiser', purchase_date: '2026-03-15' });
    },
  );

  it('Back to Product list on the error screen replaces the route with /', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async () => {
      throw new ApiError('TRANSACTION_FAILED', 'Transaction failed');
    });
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill(VALID);
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    fireEvent.press(await screen.findByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it('Cancel goes back without sending anything', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 61 }));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill(VALID);
    fireEvent.press(screen.getByText('Cancel'));
    await flush();
    expect(router.back).toHaveBeenCalled();
    expect(createProduct).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });
});

describe('ProductFormScreen (edit)', () => {
  it('prefills the fields from getProduct and shows no receipt picker preview', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    expect(Number((getProduct.mock.calls[0] as any[])[0])).toBe(7);
    expect(screen.getByLabelText('Model').props.value).toBe('HD-660S');
    expect(screen.getByLabelText('Serial number').props.value).toBe('SN-778899');
    expect(screen.getByLabelText('Store').props.value).toBe('MediaMarkt');
    expect(screen.getByLabelText('Purchase date').props.value).toBe('2026-03-15');
    expect(screen.queryByTestId('receipt-preview')).toBeNull();
  });

  it('Submit sends the changes via updateProduct (never receipt or draft_id) and goes back', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details({ brand: 'Bose' })));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    fill({ Brand: 'Bose', 'Purchase date': '2024-02-29' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(updateProduct).toHaveBeenCalledTimes(1);
    const [id, patch] = updateProduct.mock.calls[0];
    expect(Number(id)).toBe(7);
    expect(patch).toMatchObject({ brand: 'Bose', purchase_date: '2024-02-29' });
    expect(patch).not.toHaveProperty('receipt');
    expect(patch).not.toHaveProperty('receipt_image_url');
    expect(patch).not.toHaveProperty('draft_id');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('clearing an optional field sends it as null or empty string', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details({ store_name: null })));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Store').props.value).toBe('MediaMarkt'));
    fill({ Store: '' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(updateProduct).toHaveBeenCalledTimes(1));
    const patch = updateProduct.mock.calls[0][1];
    expect(patch).toHaveProperty('store_name');
    expect([null, '']).toContain(patch.store_name);
  });

  it('rejects an invalid purchase date on the client without calling updateProduct', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details()));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    fill({ 'Purchase date': '2026-02-30' });
    fireEvent.press(screen.getByText('Submit'));
    await flush();
    await flush();
    expect(updateProduct).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();
  });

  it('shows VALIDATION_ERROR from updateProduct inline and stays on the form', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async () => {
      throw new ApiError('VALIDATION_ERROR', 'Invalid input', [
        { field: 'purchase_date', message: 'Purchase date cannot be later than the earliest repair' },
      ]);
    });
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    fill({ 'Purchase date': '2026-03-20' });
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Purchase date cannot be later than the earliest repair')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(router.back).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Purchase date').props.value).toBe('2026-03-20');
  });

  it('blocks double submit while updateProduct is pending', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    let resolve!: (v: any) => void;
    const updateProduct = jest.fn(() => new Promise<any>((r) => (resolve = r)));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    fill({ Model: 'HD-800S' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(updateProduct).toHaveBeenCalledTimes(1));
    const again = screen.queryByText('Submit');
    if (again) fireEvent.press(again);
    await flush();
    await flush();
    expect(updateProduct).toHaveBeenCalledTimes(1);
    await act(async () => resolve(updated(details({ model: 'HD-800S' }))));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(updateProduct).toHaveBeenCalledTimes(1);
  });

  it('PRODUCT_NOT_FOUND when loading renders GeneralErrorScreen with Back to Product list', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => {
      throw new ApiError('PRODUCT_NOT_FOUND', 'Product not found');
    });
    const updateProduct = jest.fn();
    renderWithProviders(<ProductFormScreen mode="edit" productId={999} />, { api: { getProduct, updateProduct } });
    fireEvent.press(await screen.findByText('Back to Product list'));
    expect(screen.getAllByText(/PRODUCT_NOT_FOUND/).length).toBeGreaterThan(0);
    expect(screen.queryByText('Submit')).toBeNull();
    expect(router.replace).toHaveBeenCalledWith('/');
    expect(updateProduct).not.toHaveBeenCalled();
  });

  it('PRODUCT_NOT_FOUND from updateProduct renders GeneralErrorScreen', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async () => {
      throw new ApiError('PRODUCT_NOT_FOUND', 'Product not found');
    });
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    fill({ Brand: 'Bose' });
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Back to Product list')).toBeTruthy();
    expect(screen.getAllByText(/PRODUCT_NOT_FOUND/).length).toBeGreaterThan(0);
    expect(router.back).not.toHaveBeenCalled();
  });

  it('TRANSACTION_FAILED from updateProduct: Retry repeats the update and goes back', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest
      .fn()
      .mockRejectedValueOnce(new ApiError('TRANSACTION_FAILED', 'Transaction failed'))
      .mockResolvedValueOnce(updated(details({ brand: 'Bose' })));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    fill({ Brand: 'Bose' });
    fireEvent.press(screen.getByText('Submit'));
    fireEvent.press(await screen.findByText('Retry'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(updateProduct).toHaveBeenCalledTimes(2);
    expect(updateProduct.mock.calls[1][1]).toMatchObject({ brand: 'Bose' });
  });

  it('Cancel goes back without calling updateProduct', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn();
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Sennheiser'));
    fill({ Brand: 'Bose' });
    fireEvent.press(screen.getByText('Cancel'));
    await flush();
    expect(router.back).toHaveBeenCalled();
    expect(updateProduct).not.toHaveBeenCalled();
  });
});

describe('routes', () => {
  it('/products/new renders the add form', async () => {
    const Route = findRoute('/products/new');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 70 }));
    renderWithProviders(<Route />, { api: { createProduct } });
    fill(VALID);
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/70'));
  });

  it('/products/[id]/edit passes the id to the edit form', async () => {
    useLocalSearchParams.mockImplementation(() => ({ id: '42' }));
    useGlobalSearchParams.mockImplementation(() => ({ id: '42' }));
    const Route = findRoute('/products/[id]/edit');
    const getProduct = jest.fn(async () => details({ product_id: 42, brand: 'Dyson', model: 'V15-Detect' }));
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details({ product_id: 42 })));
    renderWithProviders(<Route />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(screen.getByLabelText('Brand').props.value).toBe('Dyson'));
    expect(Number((getProduct.mock.calls[0] as any[])[0])).toBe(42);
    fill({ Model: 'V15-Detect Absolute' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(Number(updateProduct.mock.calls[0][0])).toBe(42);
    expect(updateProduct.mock.calls[0][1]).toMatchObject({ model: 'V15-Detect Absolute' });
  });
});
