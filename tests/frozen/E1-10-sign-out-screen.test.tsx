import React from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { productListItemFixture } from '../../src/testing/fixtures';
import { ApiError } from '../../src/api/types';
import { ProductListScreen } from '../../src/screens/ProductListScreen';
import { SignInScreen } from '../../src/screens/SignInScreen';
import ProductListRoute from '../../src/app/index';
import SignInRoute from '../../src/app/sign-in';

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

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const items = () => [
  productListItemFixture({ product_id: 7, brand: 'Sennheiser', model: 'HD-660S' }),
  productListItemFixture({ product_id: 12, brand: 'Dyson', model: 'V15-Detect' }),
];

beforeEach(() => {
  jest.clearAllMocks();
});

describe('E1-10 ProductListScreen Sign out', () => {
  it('shows a "Sign out" button next to the product list', async () => {
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => items()) } });
    await screen.findAllByText(/Sennheiser/);
    expect(screen.getByLabelText('Sign out')).toBeTruthy();
    expect(screen.getAllByText('Sign out').length).toBeGreaterThan(0);
  });

  it('pressing Sign out calls auth.signOut once and then router.replace("/sign-in")', async () => {
    const pending = deferred();
    const signOut = jest.fn(() => pending.promise);
    renderWithProviders(<ProductListScreen />, {
      api: { listProducts: jest.fn(async () => items()) },
      auth: { signOut },
    });
    await screen.findAllByText(/Sennheiser/);
    fireEvent.press(screen.getByLabelText('Sign out'));
    await waitFor(() => expect(signOut).toHaveBeenCalledTimes(1));
    expect(router.replace).not.toHaveBeenCalledWith('/sign-in');
    await act(async () => {
      pending.resolve();
    });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(router.push).not.toHaveBeenCalled();
  });

  it('Sign out is available in the empty state', async () => {
    const signOut = jest.fn(async () => {});
    renderWithProviders(<ProductListScreen />, { api: { listProducts: jest.fn(async () => []) }, auth: { signOut } });
    await screen.findByText('No products yet');
    fireEvent.press(screen.getByLabelText('Sign out'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it('Sign out is available when the list request failed', async () => {
    const signOut = jest.fn(async () => {});
    const listProducts = jest.fn(async () => {
      throw new ApiError('NETWORK_ERROR', 'Network request failed');
    });
    renderWithProviders(<ProductListScreen />, { api: { listProducts }, auth: { signOut } });
    expect(await screen.findByText('Retry')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Sign out'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it('route "/" renders the Sign out button', async () => {
    const signOut = jest.fn(async () => {});
    renderWithProviders(<ProductListRoute />, { api: { listProducts: jest.fn(async () => items()) }, auth: { signOut } });
    await screen.findAllByText(/Sennheiser/);
    fireEvent.press(screen.getByLabelText('Sign out'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/sign-in'));
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});

describe('E1-10 Sign out is not on the sign-in screen', () => {
  it('SignInScreen has no Sign out button', () => {
    renderWithProviders(<SignInScreen />);
    expect(screen.getByText('Sign in')).toBeTruthy();
    expect(screen.queryByLabelText('Sign out')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
  });

  it('route /sign-in has no Sign out button', () => {
    renderWithProviders(<SignInRoute />);
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.queryByLabelText('Sign out')).toBeNull();
    expect(screen.queryByText('Sign out')).toBeNull();
  });
});
