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
jest.mock('../../src/push/register', () => ({ registerForPush: jest.fn(async () => 'registered') }));
jest.mock('../../src/push/useNotificationNavigation', () => ({ useNotificationNavigation: jest.fn() }));

const { router } = jest.requireMock('expo-router');
const { createSupabase } = jest.requireMock('../../src/supabase');
const { registerForPush } = jest.requireMock('../../src/push/register');
const { useNotificationNavigation } = jest.requireMock('../../src/push/useNotificationNavigation');

const USER_ID = '11111111-1111-4111-8111-111111111111';

function fakeSupabase(session: { user: { id: string } } | null) {
  const auth = {
    getSession: jest.fn(async () => ({ data: { session }, error: null })),
    getUser: jest.fn(async () =>
      session ? { data: { user: session.user }, error: null } : { data: { user: null }, error: { message: 'Auth session missing!', status: 401 } },
    ),
    signInWithPassword: jest.fn(async () => ({ data: { user: null, session: null }, error: { message: 'unused', status: 400 } })),
    signUp: jest.fn(async () => ({ data: { user: null, session: null }, error: { message: 'unused', status: 400 } })),
    signOut: jest.fn(async () => ({ error: null })),
    onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
  };
  return {
    rpc: jest.fn(async () => ({ data: { ok: true, device_id: 1 }, error: null })),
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

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('E3-06 RootLayout mounts push after sign-in', () => {
  it('with a session it registers for push once and mounts notification navigation', async () => {
    const supabase = fakeSupabase({ user: { id: USER_ID } });
    createSupabase.mockReturnValue(supabase);
    const RootLayout = loadLayout();
    const view = render(<RootLayout />);

    await waitFor(() => expect(registerForPush).toHaveBeenCalled());
    await waitFor(() => expect(useNotificationNavigation).toHaveBeenCalled());
    const api = registerForPush.mock.calls[0][0];
    expect(typeof api.registerDevice).toBe('function');

    view.rerender(<RootLayout />);
    await flush();
    expect(registerForPush).toHaveBeenCalledTimes(1);
  });

  it('the api passed to registerForPush calls register_device through Supabase', async () => {
    const supabase = fakeSupabase({ user: { id: USER_ID } });
    createSupabase.mockReturnValue(supabase);
    const RootLayout = loadLayout();
    render(<RootLayout />);

    await waitFor(() => expect(registerForPush).toHaveBeenCalled());
    const api = registerForPush.mock.calls[0][0];
    await act(async () => {
      await api.registerDevice({ push_token: 'ExponentPushToken[abc]', platform: 'ios' });
    });
    expect(supabase.rpc).toHaveBeenCalledWith(
      'register_device',
      expect.objectContaining({ p_push_token: 'ExponentPushToken[abc]', p_platform: 'ios' }),
    );
  });

  it('without a session it neither registers for push nor mounts notification navigation', async () => {
    const supabase = fakeSupabase(null);
    createSupabase.mockReturnValue(supabase);
    const RootLayout = loadLayout();
    render(<RootLayout />);

    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    await flush();
    expect(registerForPush).not.toHaveBeenCalled();
    expect(useNotificationNavigation).not.toHaveBeenCalled();
  });

  it('a failing registration does not crash the layout', async () => {
    registerForPush.mockRejectedValueOnce(new Error('boom'));
    const supabase = fakeSupabase({ user: { id: USER_ID } });
    createSupabase.mockReturnValue(supabase);
    const RootLayout = loadLayout();
    render(<RootLayout />);

    await waitFor(() => expect(registerForPush).toHaveBeenCalled());
    await flush();
    expect(useNotificationNavigation).toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalledWith('/sign-in');
  });
});

describe('E3-06 push is mounted only in src/app/_layout.tsx', () => {
  const src = join(__dirname, '..', '..', 'src');

  function walk(dir: string): string[] {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
  }

  it('push modules exist and no provider or screen uses them', () => {
    expect(existsSync(join(src, 'push', 'register.ts'))).toBe(true);
    expect(existsSync(join(src, 'push', 'useNotificationNavigation.ts'))).toBe(true);
    const layout = readFileSync(join(src, 'app', '_layout.tsx'), 'utf8');
    expect(layout).toMatch(/registerForPush/);
    expect(layout).toMatch(/useNotificationNavigation/);

    const files = ['screens', 'api', 'auth', 'ocr']
      .flatMap((d) => walk(join(src, d)))
      .filter((f) => /\.(tsx?|jsx?)$/.test(f));
    const offenders = files.filter((f) => /registerForPush|useNotificationNavigation/.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
