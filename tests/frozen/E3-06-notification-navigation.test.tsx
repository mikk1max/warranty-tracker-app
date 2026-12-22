import { renderHook, waitFor, act } from '@testing-library/react-native';
import * as Notifications from 'expo-notifications';
import { useNotificationNavigation } from '../../src/push/useNotificationNavigation';

jest.mock('expo-router', () => {
  const router = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), navigate: jest.fn(), canGoBack: jest.fn(() => true) };
  return {
    router,
    useRouter: () => router,
    useLocalSearchParams: jest.fn(() => ({})),
    useSegments: jest.fn(() => []),
    usePathname: jest.fn(() => '/'),
  };
});

const { router } = jest.requireMock('expo-router');
const N = Notifications as unknown as {
  addNotificationResponseReceivedListener: jest.Mock;
  getLastNotificationResponseAsync: jest.Mock;
};

function response(data: Record<string, unknown>) {
  return {
    actionIdentifier: 'expo.modules.notifications.actions.DEFAULT',
    notification: { date: 0, request: { identifier: 'n1', content: { title: 'Warranty', body: 'Expires soon', data }, trigger: null } },
  };
}

async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

let remove: jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  remove = jest.fn();
  N.addNotificationResponseReceivedListener.mockImplementation(() => ({ remove }));
  N.getLastNotificationResponseAsync.mockResolvedValue(null);
});

describe('E3-06 useNotificationNavigation', () => {
  it('tapping a notification opens the product details', async () => {
    renderHook(() => useNotificationNavigation());
    await waitFor(() => expect(N.addNotificationResponseReceivedListener).toHaveBeenCalled());
    const listener = N.addNotificationResponseReceivedListener.mock.calls[0][0];

    act(() => {
      listener(response({ product_id: 42 }));
    });

    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/products/42'));
  });

  it('a cold start from a notification opens the product details', async () => {
    N.getLastNotificationResponseAsync.mockResolvedValue(response({ product_id: 7 }));

    renderHook(() => useNotificationNavigation());

    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/products/7'));
    expect(N.getLastNotificationResponseAsync).toHaveBeenCalled();
  });

  it('without a last notification response it does not navigate', async () => {
    renderHook(() => useNotificationNavigation());
    await waitFor(() => expect(N.getLastNotificationResponseAsync).toHaveBeenCalled());
    await flush();
    expect(router.push).not.toHaveBeenCalled();
  });

  it('a notification without product_id does not navigate', async () => {
    renderHook(() => useNotificationNavigation());
    await waitFor(() => expect(N.addNotificationResponseReceivedListener).toHaveBeenCalled());
    const listener = N.addNotificationResponseReceivedListener.mock.calls[0][0];

    act(() => {
      listener(response({}));
    });
    await flush();

    expect(router.push).not.toHaveBeenCalled();
  });

  it('removes the response listener on unmount', async () => {
    const { unmount } = renderHook(() => useNotificationNavigation());
    await waitFor(() => expect(N.addNotificationResponseReceivedListener).toHaveBeenCalled());
    await flush();
    unmount();
    expect(remove).toHaveBeenCalled();
  });
});
