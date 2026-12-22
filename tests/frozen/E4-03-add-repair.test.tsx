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

const flush = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

function fill(values: Record<string, string>) {
  for (const [label, value] of Object.entries(values)) {
    fireEvent.changeText(screen.getByLabelText(label), value);
  }
}

const VALID = {
  'Repair date': '2026-11-30',
  Description: 'Replaced ear pads',
  Cost: '120.50',
  'Service center': 'Audio Fix Warsaw',
};

const extraApi = () => ({
  getProduct: jest.fn(async () => productDetailsFixture({ product_id: 7, purchase_date: '2026-03-15' })),
  listRepairs: jest.fn(async () => []),
});

function renderForm(createRepair: jest.Mock) {
  const AddRepairFormScreen = findExport('AddRepairFormScreen');
  renderWithProviders(<AddRepairFormScreen productId={7} />, { api: { ...extraApi(), createRepair } });
}

async function submitAndSettle() {
  fireEvent.press(screen.getByText('Submit'));
  await flush();
  await flush();
}

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  useLocalSearchParams.mockImplementation(() => ({}));
  useGlobalSearchParams.mockImplementation(() => ({}));
});

describe('AddRepairFormScreen', () => {
  it('renders labelled fields Repair date, Description, Cost, Service center and Submit', () => {
    renderForm(jest.fn());
    for (const label of ['Repair date', 'Description', 'Cost', 'Service center']) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    expect(screen.getByText('Submit')).toBeTruthy();
  });

  it('Submit sends the repair (cost as a number) for the product and goes back', async () => {
    const createRepair = jest.fn(async (_id: number, _input: any) => ({ repair_id: 31 }));
    renderForm(createRepair);
    fill(VALID);
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(createRepair).toHaveBeenCalledTimes(1);
    const [id, input] = createRepair.mock.calls[0] as any[];
    expect(Number(id)).toBe(7);
    expect(input).toMatchObject({
      repair_date: '2026-11-30',
      description: 'Replaced ear pads',
      cost: 120.5,
      service_center: 'Audio Fix Warsaw',
    });
    expect(typeof input.cost).toBe('number');
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('only the repair date is required; empty optional fields are not sent as strings', async () => {
    const createRepair = jest.fn(async (_id: number, _input: any) => ({ repair_id: 32 }));
    renderForm(createRepair);
    fill({ 'Repair date': '2026-12-01' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    const input = (createRepair.mock.calls[0] as any[])[1];
    expect(input).toMatchObject({ repair_date: '2026-12-01' });
    expect(input.description ?? null).toBeNull();
    expect(input.cost ?? null).toBeNull();
    expect(input.service_center ?? null).toBeNull();
  });

  it('accepts a leap day repair date (2024-02-29) and a zero cost', async () => {
    const createRepair = jest.fn(async (_id: number, _input: any) => ({ repair_id: 33 }));
    renderForm(createRepair);
    fill({ 'Repair date': '2024-02-29', Cost: '0' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect((createRepair.mock.calls[0] as any[])[1]).toMatchObject({ repair_date: '2024-02-29', cost: 0 });
  });

  it('accepts the boundary values: cost 9999999.99, description 2000 chars, service center 255 chars', async () => {
    const createRepair = jest.fn(async (_id: number, _input: any) => ({ repair_id: 34 }));
    renderForm(createRepair);
    const description = 'd'.repeat(2000);
    const center = 's'.repeat(255);
    fill({ 'Repair date': '2026-11-30', Cost: '9999999.99', Description: description, 'Service center': center });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect((createRepair.mock.calls[0] as any[])[1]).toMatchObject({
      cost: 9999999.99,
      description,
      service_center: center,
    });
  });

  it.each(['', '2025-02-29', '2026-13-01', '2026-04-31', '30-11-2026', '2026-1-5', 'yesterday'])(
    'rejects repair date "%s" inline without calling the API',
    async (date) => {
      const createRepair = jest.fn(async () => ({ repair_id: 35 }));
      renderForm(createRepair);
      fill({ ...VALID, 'Repair date': date });
      await submitAndSettle();
      expect(createRepair).not.toHaveBeenCalled();
      expect(router.back).not.toHaveBeenCalled();
      expect(screen.queryByText('Retry')).toBeNull();
      expect(screen.getByText('Submit')).toBeTruthy();
    },
  );

  it.each(['-1', '10000000', '1.234', 'abc', '12abc'])('rejects cost "%s" inline without calling the API', async (cost) => {
    const createRepair = jest.fn(async () => ({ repair_id: 36 }));
    renderForm(createRepair);
    fill({ ...VALID, Cost: cost });
    await submitAndSettle();
    expect(createRepair).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.getByText('Submit')).toBeTruthy();
  });

  it('rejects a description over 2000 characters inline without calling the API', async () => {
    const createRepair = jest.fn(async () => ({ repair_id: 37 }));
    renderForm(createRepair);
    fill({ ...VALID, Description: 'd'.repeat(2001) });
    await submitAndSettle();
    expect(createRepair).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();
  });

  it('rejects a service center over 255 characters inline without calling the API', async () => {
    const createRepair = jest.fn(async () => ({ repair_id: 38 }));
    renderForm(createRepair);
    fill({ ...VALID, 'Service center': 's'.repeat(256) });
    await submitAndSettle();
    expect(createRepair).not.toHaveBeenCalled();
    expect(router.back).not.toHaveBeenCalled();
  });

  it('shows VALIDATION_ERROR field messages from add_repair inline and allows resubmitting', async () => {
    const createRepair = jest
      .fn()
      .mockRejectedValueOnce(
        new ApiError('VALIDATION_ERROR', 'Invalid input', [
          { field: 'repair_date', message: 'Repair date cannot be before the purchase date' },
          { field: 'cost', message: 'Cost must have at most 2 decimal places' },
        ]),
      )
      .mockResolvedValueOnce({ repair_id: 39 });
    renderForm(createRepair);
    fill({ ...VALID, 'Repair date': '2026-03-14' });
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Repair date cannot be before the purchase date')).toBeTruthy();
    expect(screen.getByText('Cost must have at most 2 decimal places')).toBeTruthy();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.queryByText('Back to Product list')).toBeNull();
    expect(router.back).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Description').props.value).toBe('Replaced ear pads');

    fill({ 'Repair date': '2026-03-15' });
    fireEvent.press(screen.getByText('Submit'));
    await waitFor(() => expect(router.back).toHaveBeenCalled());
    expect(createRepair).toHaveBeenCalledTimes(2);
    expect((createRepair.mock.calls[1] as any[])[1]).toMatchObject({ repair_date: '2026-03-15' });
  });

  it('a future repair date rejected by the server (today + 2) is shown inline', async () => {
    const createRepair = jest.fn(async () => {
      throw new ApiError('VALIDATION_ERROR', 'Invalid input', [
        { field: 'repair_date', message: 'Repair date must not be in the future' },
      ]);
    });
    renderForm(createRepair);
    fill({ ...VALID, 'Repair date': '2026-12-24' });
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Repair date must not be in the future')).toBeTruthy();
    expect(router.back).not.toHaveBeenCalled();
    expect(screen.queryByText('Retry')).toBeNull();
  });

  it('PRODUCT_NOT_FOUND on submit renders GeneralErrorScreen with Back to Product list', async () => {
    const createRepair = jest.fn(async () => {
      throw new ApiError('PRODUCT_NOT_FOUND', 'Product not found');
    });
    renderForm(createRepair);
    fill(VALID);
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getAllByText(/PRODUCT_NOT_FOUND/).length).toBeGreaterThan(0);
    expect(router.back).not.toHaveBeenCalled();
    fireEvent.press(screen.getByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
  });

  it('DB_ERROR on submit renders GeneralErrorScreen; Retry repeats the same request and then goes back', async () => {
    const createRepair = jest
      .fn()
      .mockRejectedValueOnce(new ApiError('DB_ERROR', 'Database error'))
      .mockResolvedValueOnce({ repair_id: 40 });
    renderForm(createRepair);
    fill(VALID);
    fireEvent.press(screen.getByText('Submit'));
    expect(await screen.findByText('Retry')).toBeTruthy();
    expect(screen.getAllByText(/DB_ERROR/).length).toBeGreaterThan(0);
    expect(router.back).not.toHaveBeenCalled();
    fireEvent.press(screen.getByText('Retry'));
    await waitFor(() => expect(createRepair).toHaveBeenCalledTimes(2));
    expect((createRepair.mock.calls[1] as any[])[1]).toMatchObject({ repair_date: '2026-11-30', cost: 120.5 });
    expect(Number((createRepair.mock.calls[1] as any[])[0])).toBe(7);
  });
});
