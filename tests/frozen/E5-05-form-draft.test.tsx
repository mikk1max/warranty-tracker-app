import React from 'react';
import { Pressable, Text } from 'react-native';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { ocrDraftFixture, productDetailsFixture } from '../../src/testing/fixtures';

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
    usePathname: jest.fn(() => '/products/new'),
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

const valueOf = (label: string) => screen.getByLabelText(label).props.value ?? '';

const RAW_URL = 'http://localhost:54321/storage/v1/object/sign/receipts/u1/ocr-31.jpg?token=abc';

const DRAFT = () =>
  ocrDraftFixture({
    draft_id: 31,
    raw_image_url: RAW_URL,
    extracted_data: { brand: 'Bosch', model: 'GSR 12V-15', purchase_date: '2026-05-04', store_name: 'MediaMarkt Warszawa' },
  });

beforeEach(() => {
  jest.clearAllMocks();
});

describe('ProductFormScreen (add): Scan Receipt', () => {
  it('Scan Receipt pushes /ocr', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    renderWithProviders(<ProductFormScreen mode="add" />, { api: {} });
    fireEvent.press(screen.getByText('Scan Receipt'));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/ocr'));
  });

  it('the edit form has no Scan Receipt (the receipt is not editable)', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const getProduct = jest.fn(async (_id: number) => productDetailsFixture({ product_id: 7 }));
    renderWithProviders(<ProductFormScreen mode="edit" productId={7} />, { api: { getProduct } });
    await waitFor(() => expect(valueOf('Brand')).toBe('Acme'));
    expect(screen.queryByText('Scan Receipt')).toBeNull();
  });
});

describe('ProductFormScreen (add) with a confirmed OCR draft', () => {
  it('fills the fields from extracted_data and previews raw_image_url', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    renderWithProviders(<ProductFormScreen mode="add" />, { api: {}, draft: DRAFT() });
    await waitFor(() => expect(valueOf('Brand')).toBe('Bosch'));
    expect(valueOf('Model')).toBe('GSR 12V-15');
    expect(valueOf('Purchase date')).toBe('2026-05-04');
    expect(valueOf('Store')).toBe('MediaMarkt Warszawa');
    expect(collectUris(screen.getByTestId('receipt-preview'))).toContain(RAW_URL);
  });

  it('Submit sends draft_id instead of receipt, with the (corrected) form values, and replaces the route', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 77 }));
    renderWithProviders(<ProductFormScreen mode="add" />, { api: { createProduct }, draft: DRAFT() });
    await waitFor(() => expect(valueOf('Brand')).toBe('Bosch'));
    fireEvent.changeText(screen.getByLabelText('Model'), 'GSR 12V-35');
    fireEvent.changeText(screen.getByLabelText('Serial number'), 'SN-OCR-1');
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/77'));
    expect(createProduct).toHaveBeenCalledTimes(1);
    const input = createProduct.mock.calls[0][0];
    expect(input).toMatchObject({
      brand: 'Bosch',
      model: 'GSR 12V-35',
      serial_number: 'SN-OCR-1',
      store_name: 'MediaMarkt Warszawa',
      purchase_date: '2026-05-04',
      draft_id: 31,
    });
    expect(input.receipt).toBeUndefined();
  });

  it('a partial draft fills only the extracted fields; the user completes the rest and submits with draft_id', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 78 }));
    renderWithProviders(<ProductFormScreen mode="add" />, {
      api: { createProduct },
      draft: ocrDraftFixture({ draft_id: 40, raw_image_url: RAW_URL, extracted_data: { brand: 'Philips' } }),
    });
    await waitFor(() => expect(valueOf('Brand')).toBe('Philips'));
    expect(valueOf('Model')).toBe('');
    expect(valueOf('Purchase date')).toBe('');
    fireEvent.changeText(screen.getByLabelText('Model'), 'HD9252');
    fireEvent.changeText(screen.getByLabelText('Purchase date'), '2024-02-29');
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/78'));
    const input = createProduct.mock.calls[0][0];
    expect(input).toMatchObject({ brand: 'Philips', model: 'HD9252', purchase_date: '2024-02-29', draft_id: 40 });
    expect(input.receipt).toBeUndefined();
  });

  it('fills the form when the draft is confirmed while the form is already mounted (back from /ocr)', async () => {
    const ProductFormScreen = findExport('ProductFormScreen');
    const useOcrDraft = findExport('useOcrDraft');
    function ConfirmProbe() {
      const { setDraft } = useOcrDraft();
      return (
        <Pressable onPress={() => setDraft(DRAFT())}>
          <Text>probe confirm</Text>
        </Pressable>
      );
    }
    const createProduct = jest.fn(async (_input: any) => ({ product_id: 79 }));
    renderWithProviders(
      <>
        <ProductFormScreen mode="add" />
        <ConfirmProbe />
      </>,
      { api: { createProduct } },
    );
    await flush();
    expect(valueOf('Brand')).toBe('');
    fireEvent.press(screen.getByText('probe confirm'));
    await waitFor(() => expect(valueOf('Brand')).toBe('Bosch'));
    expect(valueOf('Store')).toBe('MediaMarkt Warszawa');
    expect(collectUris(screen.getByTestId('receipt-preview'))).toContain(RAW_URL);
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/products/79'));
    expect(createProduct.mock.calls[0][0]).toMatchObject({ draft_id: 31, brand: 'Bosch' });
    expect(createProduct.mock.calls[0][0].receipt).toBeUndefined();
  });
});
