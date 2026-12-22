import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productListItemFixture } from '../../src/testing/fixtures';
import { ProductListScreen } from '../../src/screens/ProductListScreen';
import { SupabaseAuthAdapter } from '../../src/auth/SupabaseAuthAdapter';
import type { SupabaseLike } from '../../src/api/supabaseLike';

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

const { router } = jest.requireMock('expo-router');
const { createSupabase } = jest.requireMock('../../src/supabase');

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

beforeEach(() => {
  jest.clearAllMocks();
});

describe('E1-10 Sign out clears the session', () => {
  it('after Sign out getSession is null and opening the app again redirects to /sign-in', async () => {
    const supabase = fakeSupabase({ user: { id: USER_ID } });
    const adapter = new SupabaseAuthAdapter(supabase as unknown as SupabaseLike);
    expect(await adapter.getSession()).toMatchObject({ userId: USER_ID });

    const view = renderWithProviders(<ProductListScreen />, {
      api: { listProducts: jest.fn(async () => [productListItemFixture({ product_id: 7, brand: 'Sennheiser' })]) },
      auth: adapter,
    });
    await screen.findAllByText(/Sennheiser/);
    fireEvent.press(screen.getByLabelText('Sign out'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    expect(supabase.auth.signOut).toHaveBeenCalled();
    expect(await adapter.getSession()).toBeNull();
    view.unmount();

    router.replace.mockClear();
    createSupabase.mockReturnValue(supabase);
    const RootLayout = require('../../src/app/_layout').default as React.ComponentType;
    render(<RootLayout />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(supabase.auth.getSession).toHaveBeenCalled();
  });
});
