import React from 'react';
import { ActionSheetIOS, Alert } from 'react-native';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import * as ImagePicker from 'expo-image-picker';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productDetailsFixture } from '../../src/testing/fixtures';
import { ApiError, type ProductDetails, type Warranty } from '../../src/api/types';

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

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

const PERIOD = 'Commercial warranty period (months)';
const TERMS = 'Commercial warranty terms';

const ASSET_URI = 'file:///var/mobile/Containers/Data/tmp/receipt-206.jpg';
const ASSET = { uri: ASSET_URI, width: 800, height: 1200, fileName: 'receipt-206.jpg', mimeType: 'image/jpeg', type: 'image' };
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
    .filter((el) => !/scan receipt|commercial warranty/i.test(String([].concat(el.props.children ?? []).join(''))));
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

const valueOf = (label: string) => screen.getByLabelText(label).props.value ?? '';

const VALID = {
  Brand: 'Sennheiser',
  Model: 'HD-660S',
  'Serial number': 'SN-778899',
  Store: 'MediaMarkt',
  'Purchase date': '2026-03-15',
};

const warranty = (o: Partial<Warranty> & Pick<Warranty, 'type'>): Warranty =>
  ({
    period_months: o.type === 'statutory' ? 24 : 36,
    expiry_date: '2028-03-15',
    remaining_days: 400,
    state: 'active',
    terms: null,
    ...o,
  }) as Warranty;

const STATUTORY = warranty({ type: 'statutory', period_months: 24, expiry_date: '2028-03-15' });
const COMMERCIAL = warranty({ type: 'commercial', period_months: 36, expiry_date: '2029-03-15', terms: 'Manufacturer 3y' });

const details = (overrides: Partial<ProductDetails> = {}) =>
  productDetailsFixture({
    product_id: 7,
    brand: 'Sennheiser',
    model: 'HD-660S',
    serial_number: 'SN-778899',
    store_name: 'MediaMarkt',
    purchase_date: '2026-03-15',
    receipt_url: 'http://localhost:3000/files/receipts/abc.jpg?exp=1800000000&sig=deadbeef',
    warranties: [STATUTORY, COMMERCIAL],
    ...overrides,
  });

const updated = (d: ProductDetails) => ({ product: d, warranties: [] as unknown[] });

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  picker.launchImageLibraryAsync.mockImplementation(async () => ({ canceled: false, assets: [ASSET] }));
  picker.launchCameraAsync.mockImplementation(async () => ({ canceled: false, assets: [ASSET] }));
});

describe('ProductFormScreen (add) commercial warranty fields', () => {
  it('renders labelled commercial period and terms fields, empty by default', () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    renderWithProviders(<ProductFormScreen mode="add" />, { api: {} });
    expect(screen.getByLabelText(PERIOD)).toBeTruthy();
    expect(screen.getByLabelText(TERMS)).toBeTruthy();
    expect(valueOf(PERIOD)).toBe('');
    expect(valueOf(TERMS)).toBe('');
  });

  it('does not offer an editable statutory warranty field', () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    renderWithProviders(<ProductFormScreen mode="add" />, { api: {} });
    expect(screen.queryAllByLabelText(/statutory/i)).toHaveLength(0);
  });

  it('Submit sends the commercial period as an integer together with terms', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 70 }));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill({ ...VALID, [PERIOD]: '36', [TERMS]: 'Manufacturer warranty, 3 years' });
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/70'));
    expect(createProduct).toHaveBeenCalledTimes(1);
    const input = createProduct.mock.calls[0][0];
    expect(input).toMatchObject({
      brand: 'Sennheiser',
      purchase_date: '2026-03-15',
      commercial_period_months: 36,
      commercial_terms: 'Manufacturer warranty, 3 years',
    });
    expect(typeof input.commercial_period_months).toBe('number');
  });

  it.each([
    ['1', 1],
    ['120', 120],
  ])('accepts the boundary period %s', async (text, months) => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 71 }));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill({ ...VALID, [PERIOD]: text });
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/71'));
    expect(createProduct.mock.calls[0][0]).toMatchObject({ commercial_period_months: months });
  });

  it('an empty period sends no commercial warranty (period and terms absent or null)', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 72 }));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill(VALID);
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/72'));
    const input = createProduct.mock.calls[0][0];
    expect(input.commercial_period_months == null).toBe(true);
    expect(input.commercial_terms == null || input.commercial_terms === '').toBe(true);
  });

  it('shows VALIDATION_ERROR messages for the commercial fields inline and allows resubmitting', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest
      .fn()
      .mockRejectedValueOnce(
        new ApiError('VALIDATION_ERROR', 'Invalid input', [
          { field: 'commercial_period_months', message: 'Commercial period must be between 1 and 120 months' },
          { field: 'commercial_terms', message: 'Commercial terms must be at most 2000 characters' },
        ]),
      )
      .mockResolvedValueOnce({ product_id: 73 });
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill({ ...VALID, [PERIOD]: '12', [TERMS]: 'Extended' });
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Commercial period must be between 1 and 120 months')).toBeTruthy();
    expect(screen.getByText('Commercial terms must be at most 2000 characters')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
    expect(valueOf(PERIOD)).toBe('12');
    expect(valueOf(TERMS)).toBe('Extended');

    fill({ [PERIOD]: '24' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/73'));
    expect(createProduct).toHaveBeenCalledTimes(2);
    expect(createProduct.mock.calls[1][0]).toMatchObject({ commercial_period_months: 24, commercial_terms: 'Extended' });
  });

  it.each(['0', '121', '12.5', '-3', 'abc'])(
    'period %s is rejected inline (client-side or by the server) without navigating',
    async (text) => {
      const ProductFormScreen = findExport('ProductFormScreen');
      const MESSAGE = 'Commercial period must be an integer between 1 and 120';
      const createProduct = jest.fn(async (input: any) => {
        const v = input.commercial_period_months;
        if (Number.isInteger(v) && v >= 1 && v <= 120) return { product_id: 74 };
        throw new ApiError('VALIDATION_ERROR', 'Invalid input', [{ field: 'commercial_period_months', message: MESSAGE }]);
      });
      renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
      fill({ ...VALID, [PERIOD]: text });
      await pickReceipt();
      fireEvent.press(screen.getByText('Submit'));
      await flush();
      await flush();
      await waitFor(() => expect(screen.getByText('Submit')).toBeTruthy());
      expect(router.replace).not.toHaveBeenCalled();
      expect(screen.queryByText('Retry')).toBeNull();
      if (createProduct.mock.calls.length > 0) {
        expect(await screen.findByText(MESSAGE)).toBeTruthy();
      }
    },
  );

  it('terms without a period are rejected inline (client-side or by the server) without navigating', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const MESSAGE = 'Commercial terms require a warranty period';
    const createProduct = jest.fn(async (input: any) => {
      if (input.commercial_period_months == null && input.commercial_terms) {
        throw new ApiError('VALIDATION_ERROR', 'Invalid input', [{ field: 'commercial_terms', message: MESSAGE }]);
      }
      return { product_id: 75 };
    });
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct } });
    fill({ ...VALID, [TERMS]: 'Lifetime support' });
    await pickReceipt();
    fireEvent.press(screen.getByText('Submit'));
    await flush();
    await flush();
    await waitFor(() => expect(screen.getByText('Submit')).toBeTruthy());
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByText('Retry')).toBeNull();
    if (createProduct.mock.calls.length > 0) {
      expect(await screen.findByText(MESSAGE)).toBeTruthy();
    }
  });
});

describe('ProductFormScreen (edit) commercial warranty fields', () => {
  it('prefills period and terms from the commercial warranty record', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct } });
    await waitFor(() => expect(valueOf('Brand')).toBe('Sennheiser'));
    await waitFor(() => expect(valueOf(PERIOD)).toBe('36'));
    expect(valueOf(TERMS)).toBe('Manufacturer 3y');
  });

  it('prefills empty commercial fields for a product without a commercial warranty (statutory period is not used)', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details({ warranties: [STATUTORY] }));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct } });
    await waitFor(() => expect(valueOf('Brand')).toBe('Sennheiser'));
    await flush();
    expect(valueOf(PERIOD)).toBe('');
    expect(valueOf(TERMS)).toBe('');
  });

  it('clearing the period sends commercial_period_months: null (removes the warranty) without stale terms', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details({ warranties: [STATUTORY] })));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(valueOf(PERIOD)).toBe('36'));
    fill({ [PERIOD]: '' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(updateProduct).toHaveBeenCalledTimes(1);
    const [id, patch] = updateProduct.mock.calls[0];
    expect(Number(id)).toBe(7);
    expect(patch).toHaveProperty('commercial_period_months', null);
    expect(patch.commercial_terms == null || patch.commercial_terms === '').toBe(true);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('changing the period sends the new integer period', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details()));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(valueOf(PERIOD)).toBe('36'));
    fill({ [PERIOD]: '60' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    const patch = updateProduct.mock.calls[0][1];
    expect(patch).toMatchObject({ commercial_period_months: 60 });
    if ('commercial_terms' in patch) expect(patch.commercial_terms).toBe('Manufacturer 3y');
  });

  it('clearing only the terms sends commercial_terms as null or empty string and keeps the period', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details()));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(valueOf(TERMS)).toBe('Manufacturer 3y'));
    fill({ [TERMS]: '' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    const patch = updateProduct.mock.calls[0][1];
    expect(patch).toHaveProperty('commercial_terms');
    expect([null, '']).toContain(patch.commercial_terms);
    if ('commercial_period_months' in patch) expect(patch.commercial_period_months).toBe(36);
  });

  it('adds a commercial warranty to a product that had none', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async () => details({ warranties: [STATUTORY] }));
    const updateProduct = jest.fn(async (_id: any, _patch: any) => updated(details()));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(valueOf('Brand')).toBe('Sennheiser'));
    fill({ [PERIOD]: '12', [TERMS]: 'Store extended' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(updateProduct.mock.calls[0][1]).toMatchObject({ commercial_period_months: 12, commercial_terms: 'Store extended' });
  });

  it('a commercial_terms VALIDATION_ERROR from update is shown inline', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const MESSAGE = 'Commercial terms are allowed only with a warranty period';
    const getProduct = jest.fn(async () => details());
    const updateProduct = jest.fn(async () => {
      throw new ApiError('VALIDATION_ERROR', 'Invalid input', [{ field: 'commercial_terms', message: MESSAGE }]);
    });
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct, updateProduct } });
    await waitFor(() => expect(valueOf(TERMS)).toBe('Manufacturer 3y'));
    fill({ [TERMS]: 'Changed terms' });
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText(MESSAGE)).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(router.back).not.toHaveBeenCalled();
  });
});
