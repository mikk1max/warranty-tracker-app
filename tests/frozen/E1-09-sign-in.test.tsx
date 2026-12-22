import React from 'react';
import { Text } from 'react-native';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { renderWithProviders } from '../../src/testing/renderWithProviders';
import { SignInScreen } from '../../src/screens/SignInScreen';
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
    usePathname: jest.fn(() => '/sign-in'),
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
  let reject!: (e: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function visibleTexts(): string[] {
  return screen
    .UNSAFE_getAllByType(Text)
    .map((t) => {
      const c = t.props.children;
      return Array.isArray(c) ? c.join('') : typeof c === 'string' || typeof c === 'number' ? String(c) : '';
    })
    .filter((s) => s.trim().length > 0);
}

function fill(email: string, password: string) {
  fireEvent.changeText(screen.getByLabelText('Email'), email);
  fireEvent.changeText(screen.getByLabelText('Password'), password);
}

beforeEach(() => {
  jest.clearAllMocks();
});

describe('E1-09 SignInScreen', () => {
  it('renders Email and a secure Password field with Sign in and Create account buttons', () => {
    renderWithProviders(<SignInScreen />);
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(true);
    expect(screen.getByText('Sign in')).toBeTruthy();
    expect(screen.getByText('Create account')).toBeTruthy();
  });

  it('Sign in calls auth.signIn(email, password) and then router.replace("/")', async () => {
    const signIn = jest.fn(async () => {});
    const signUp = jest.fn(async () => {});
    renderWithProviders(<SignInScreen />, { auth: { signIn, signUp } });
    fill('anna@example.com', 'correct-horse-1');
    fireEvent.press(screen.getByText('Sign in'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(signIn).toHaveBeenCalledWith('anna@example.com', 'correct-horse-1');
    expect(signUp).not.toHaveBeenCalled();
  });

  it('Create account calls auth.signUp(email, password) and then router.replace("/")', async () => {
    const signIn = jest.fn(async () => {});
    const signUp = jest.fn(async () => {});
    renderWithProviders(<SignInScreen />, { auth: { signIn, signUp } });
    fill('new@example.com', 'new-password-1');
    fireEvent.press(screen.getByText('Create account'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(signUp).toHaveBeenCalledTimes(1);
    expect(signUp).toHaveBeenCalledWith('new@example.com', 'new-password-1');
  });

  it('a failed sign in shows an inline error, no GeneralErrorScreen, no navigation, and can be retried', async () => {
    const signIn = jest
      .fn<Promise<void>, [string, string]>()
      .mockRejectedValueOnce(Object.assign(new Error('Invalid login credentials'), { status: 400 }))
      .mockResolvedValueOnce(undefined);
    renderWithProviders(<SignInScreen />, { auth: { signIn } });
    const before = visibleTexts();
    fill('anna@example.com', 'wrong-password');
    fireEvent.press(screen.getByText('Sign in'));
    await waitFor(() => expect(visibleTexts().filter((t) => !before.includes(t)).length).toBeGreaterThan(0));
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.queryByText('Back to Product list')).toBeNull();
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.getByLabelText('Password')).toBeTruthy();

    fill('anna@example.com', 'correct-horse-1');
    fireEvent.press(screen.getByText('Sign in'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(signIn).toHaveBeenCalledTimes(2);
    expect(signIn).toHaveBeenLastCalledWith('anna@example.com', 'correct-horse-1');
  });

  it('a failed account creation shows an inline error and does not navigate', async () => {
    const signUp = jest.fn(async () => {
      throw Object.assign(new Error('User already registered'), { status: 422 });
    });
    renderWithProviders(<SignInScreen />, { auth: { signUp } });
    const before = visibleTexts();
    fill('anna@example.com', 'whatever-1');
    fireEvent.press(screen.getByText('Create account'));
    await waitFor(() => expect(visibleTexts().filter((t) => !before.includes(t)).length).toBeGreaterThan(0));
    expect(router.replace).not.toHaveBeenCalled();
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.getByText('Sign in')).toBeTruthy();
  });

  it('blocks a double submit while signing in', async () => {
    const pending = deferred();
    const signIn = jest.fn(() => pending.promise);
    const signUp = jest.fn(async () => {});
    renderWithProviders(<SignInScreen />, { auth: { signIn, signUp } });
    fill('anna@example.com', 'correct-horse-1');
    fireEvent.press(screen.getByText('Sign in'));
    fireEvent.press(screen.getByText('Sign in'));
    fireEvent.press(screen.getByText('Create account'));
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(signUp).not.toHaveBeenCalled();
    await act(async () => {
      pending.resolve();
    });
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(signIn).toHaveBeenCalledTimes(1);
  });
});

describe('E1-09 /sign-in route', () => {
  it('renders the sign-in screen and navigates to "/" after a successful sign in', async () => {
    const signIn = jest.fn(async () => {});
    renderWithProviders(<SignInRoute />, { auth: { signIn } });
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.getByLabelText('Password')).toBeTruthy();
    expect(screen.getByText('Create account')).toBeTruthy();
    fill('anna@example.com', 'correct-horse-1');
    fireEvent.press(screen.getByText('Sign in'));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/'));
    expect(signIn).toHaveBeenCalledWith('anna@example.com', 'correct-horse-1');
  });
});
