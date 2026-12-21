import React from 'react';
import { Text, Pressable } from 'react-native';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join, basename, relative } from 'path';
import { renderWithProviders } from '../../src/testing/renderWithProviders';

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
const root = join(__dirname, '..', '..');
const srcDir = join(root, 'src');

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

beforeEach(() => {
  jest.clearAllMocks();
});

describe('SignInScreen', () => {
  it('signs in with the entered email', async () => {
    const SignInScreen = findExport('SignInScreen');
    const signIn = jest.fn(async () => {});
    renderWithProviders(<SignInScreen />, { auth: { signIn, getToken: async () => null } });
    fireEvent.changeText(screen.getByLabelText('Email'), 'anna@example.com');
    fireEvent.press(screen.getByText('Sign in'));
    await waitFor(() => expect(signIn).toHaveBeenCalledTimes(1));
    expect(signIn).toHaveBeenCalledWith(expect.stringMatching(/^\s*anna@example\.com\s*$/));
  });

  it('is rendered by the /sign-in route', async () => {
    const Route = findRoute('/sign-in');
    const signIn = jest.fn(async () => {});
    renderWithProviders(<Route />, { auth: { signIn, getToken: async () => null } });
    expect(screen.getByLabelText('Email')).toBeTruthy();
    fireEvent.changeText(screen.getByLabelText('Email'), 'bob@example.com');
    fireEvent.press(screen.getByText('Sign in'));
    await waitFor(() => expect(signIn).toHaveBeenCalledWith(expect.stringContaining('bob@example.com')));
  });
});

describe('GeneralErrorScreen', () => {
  const error = { code: 'TRANSACTION_FAILED', message: 'Something broke' };

  it('shows the error code and message', () => {
    const GeneralErrorScreen = findExport('GeneralErrorScreen');
    renderWithProviders(<GeneralErrorScreen error={error} onRetry={jest.fn()} />);
    expect(screen.getAllByText(/TRANSACTION_FAILED/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Something broke/).length).toBeGreaterThan(0);
  });

  it('Retry calls onRetry', () => {
    const GeneralErrorScreen = findExport('GeneralErrorScreen');
    const onRetry = jest.fn();
    renderWithProviders(<GeneralErrorScreen error={error} onRetry={onRetry} />);
    fireEvent.press(screen.getByText('Retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(router.replace).not.toHaveBeenCalled();
  });

  it('Back to Product list replaces the route with /', () => {
    const GeneralErrorScreen = findExport('GeneralErrorScreen');
    const onRetry = jest.fn();
    renderWithProviders(<GeneralErrorScreen error={{ code: 'PRODUCT_NOT_FOUND', message: 'x' }} onRetry={onRetry} />);
    fireEvent.press(screen.getByText('Back to Product list'));
    expect(router.replace).toHaveBeenCalledWith('/');
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('renders extraAction and calls its handler', () => {
    const GeneralErrorScreen = findExport('GeneralErrorScreen');
    const onPress = jest.fn();
    const onRetry = jest.fn();
    renderWithProviders(
      <GeneralErrorScreen
        error={{ code: 'UPLOAD_FAILED', message: 'Upload failed' }}
        onRetry={onRetry}
        extraAction={{ label: 'Fill manually', onPress }}
      />,
    );
    expect(screen.getByText('Retry')).toBeTruthy();
    expect(screen.getByText('Back to Product list')).toBeTruthy();
    fireEvent.press(screen.getByText('Fill manually'));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('without extraAction shows no extra button', () => {
    const GeneralErrorScreen = findExport('GeneralErrorScreen');
    renderWithProviders(<GeneralErrorScreen error={{ code: 'NETWORK_ERROR', message: 'Offline' }} onRetry={jest.fn()} />);
    expect(screen.queryByText('Fill manually')).toBeNull();
    expect(screen.getByText('Retry')).toBeTruthy();
  });
});

describe('renderWithProviders and OcrDraftProvider', () => {
  const draft = {
    draft_id: 21,
    raw_image_url: 'http://localhost:3000/files/receipts/a.jpg?sig=1',
    extracted_data: { brand: 'Bosch', purchase_date: '2026-06-01' },
  };

  function Probe() {
    const useOcrDraft = findExport('useOcrDraft');
    const { draft: current, setDraft, clear } = useOcrDraft();
    return (
      <>
        <Text testID="probe-draft">{current ? `draft ${current.draft_id}` : 'no draft'}</Text>
        <Pressable onPress={() => setDraft({ ...draft, draft_id: 99 })}>
          <Text>probe-set</Text>
        </Pressable>
        <Pressable onPress={() => clear()}>
          <Text>probe-clear</Text>
        </Pressable>
      </>
    );
  }

  it('starts without a draft by default', () => {
    renderWithProviders(<Probe />);
    expect(screen.getByText('no draft')).toBeTruthy();
  });

  it('exposes the initial draft and supports setDraft and clear', async () => {
    renderWithProviders(<Probe />, { draft });
    expect(screen.getByText('draft 21')).toBeTruthy();
    fireEvent.press(screen.getByText('probe-set'));
    await waitFor(() => expect(screen.getByText('draft 99')).toBeTruthy());
    fireEvent.press(screen.getByText('probe-clear'));
    await waitFor(() => expect(screen.getByText('no draft')).toBeTruthy());
  });
});
