import React from 'react';
import { render, waitFor, act } from '@testing-library/react-native';
import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

jest.mock('expo-router', () => {
  const React = require('react');
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), navigate: jest.fn(), canGoBack: jest.fn(() => true) };
  const Passthrough = ({ children }: any) => children ?? null;
  const Stack: any = Passthrough;
  Stack.Screen = () => null;
  const Redirect = ({ href }: { href: string }) => {
    React.useEffect(() => {
      router.replace(href);
    }, [href]);
    return null;
  };
  return {
    router,
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    useGlobalSearchParams: jest.fn(() => ({})),
    useSegments: jest.fn(() => []),
    usePathname: jest.fn(() => '/'),
    useFocusEffect: jest.fn(),
    useRootNavigationState: jest.fn(() => ({ key: 'root' })),
    SplashScreen: { preventAutoHideAsync: jest.fn(async () => true), hideAsync: jest.fn(async () => true) },
    Stack,
    Slot: Passthrough,
    Redirect,
    Link: Passthrough,
  };
});

jest.mock('../../src/supabase', () => ({ createSupabase: jest.fn() }));

jest.mock('../../src/api/client', () => {
  const actual = jest.requireActual('../../src/api/client');
  return { ...actual, createApiClient: jest.fn((opts: any) => actual.createApiClient(opts)) };
});

const { router } = jest.requireMock('expo-router');
const { createSupabase } = jest.requireMock('../../src/supabase');
const { createApiClient } = jest.requireMock('../../src/api/client');

const USER_ID = '11111111-1111-4111-8111-111111111111';

function fakeSupabase(session: { user: { id: string } } | null) {
  let current = session;
  const auth = {
    getSession: jest.fn(async () => ({ data: { session: current }, error: null })),
    getUser: jest.fn(async () =>
      current ? { data: { user: current.user }, error: null } : { data: { user: null }, error: { message: 'Auth session missing!', status: 401 } },
    ),
    signInWithPassword: jest.fn(async () => ({ data: { user: null, session: null }, error: { message: 'unused', status: 400 } })),
    signUp: jest.fn(async () => ({ data: { user: null, session: null }, error: { message: 'unused', status: 400 } })),
    signOut: jest.fn(async () => {
      current = null;
      return { error: null };
    }),
    onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
  };
  return {
    rpc: jest.fn(async () => ({ data: { ok: true }, error: null })),
    functions: { invoke: jest.fn(async () => ({ data: { ok: true }, error: null })) },
    storage: {
      from: jest.fn(() => ({
        upload: jest.fn(async () => ({ data: null, error: null })),
        createSignedUrl: jest.fn(async () => ({ data: { signedUrl: 'https://signed.test/x' }, error: null })),
        remove: jest.fn(async () => ({ data: null, error: null })),
      })),
    },
    auth,
  };
}

function loadLayout(): React.ComponentType {
  return require('../../src/app/_layout').default;
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('E1-09 RootLayout', () => {
  it('without a session it creates the Supabase client and redirects to /sign-in', async () => {
    const supabase = fakeSupabase(null);
    createSupabase.mockReturnValue(supabase);
    const RootLayout = loadLayout();
    render(<RootLayout />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    expect(createSupabase).toHaveBeenCalled();
    expect(supabase.auth.getSession).toHaveBeenCalled();
    expect(createApiClient).toHaveBeenCalledWith(expect.objectContaining({ supabase }));
  });

  it('with a session it does not redirect to /sign-in', async () => {
    const supabase = fakeSupabase({ user: { id: USER_ID } });
    createSupabase.mockReturnValue(supabase);
    const RootLayout = loadLayout();
    render(<RootLayout />);
    await waitFor(() => expect(supabase.auth.getSession).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(router.replace).not.toHaveBeenCalledWith('/sign-in');
  });

  it('onUnauthenticated signs out through supabase.auth and replaces the route with /sign-in', async () => {
    const supabase = fakeSupabase({ user: { id: USER_ID } });
    createSupabase.mockReturnValue(supabase);
    const RootLayout = loadLayout();
    render(<RootLayout />);
    await waitFor(() => expect(createApiClient).toHaveBeenCalled());
    const options = createApiClient.mock.calls[createApiClient.mock.calls.length - 1][0];
    expect(options.supabase).toBe(supabase);
    expect(typeof options.onUnauthenticated).toBe('function');
    router.replace.mockClear();
    await act(async () => {
      await options.onUnauthenticated();
    });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    expect(supabase.auth.signOut).toHaveBeenCalled();
  });
});

describe('E1-09 no traces of the old HTTP client and DevAuthAdapter', () => {
  const root = join(__dirname, '..', '..');

  function walk(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  }

  it('DevAuthAdapter is removed and EXPO_PUBLIC_API_URL is not referenced in src', () => {
    const files = walk(join(root, 'src')).filter((f) => /\.(tsx?|jsx?)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((f) => /DevAuthAdapter\.(tsx?|jsx?)$/.test(f))).toBe(false);
    const offenders = files.filter((f) => /EXPO_PUBLIC_API_URL|DevAuthAdapter/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('src/auth/SupabaseAuthAdapter exists', () => {
    expect(walk(join(root, 'src', 'auth')).some((f) => /SupabaseAuthAdapter\.tsx?$/.test(f))).toBe(true);
  });
});
