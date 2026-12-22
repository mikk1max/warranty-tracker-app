type RegisterFn = (api: { registerDevice: jest.Mock }) => Promise<'registered' | 'denied' | 'unavailable'>;

function setup(opts: { constants?: any } = {}) {
  jest.resetModules();
  if (opts.constants !== undefined) {
    jest.doMock('expo-constants', () => ({ __esModule: true, default: opts.constants }));
  }
  const Notifications = require('expo-notifications');
  const registerForPush: RegisterFn = require('../../src/push/register').registerForPush;
  const api = { registerDevice: jest.fn(async () => undefined) };
  return { Notifications, registerForPush, api };
}

const granted = { status: 'granted', granted: true, canAskAgain: true };
const denied = { status: 'denied', granted: false, canAskAgain: false };

afterEach(() => {
  jest.dontMock('expo-constants');
});

describe('E3-06 registerForPush', () => {
  it('with permission granted it registers the Expo token with platform ios', async () => {
    const { Notifications, registerForPush, api } = setup();
    Notifications.getPermissionsAsync.mockResolvedValue(granted);
    Notifications.requestPermissionsAsync.mockResolvedValue(granted);
    Notifications.getExpoPushTokenAsync.mockResolvedValue({ data: 'ExponentPushToken[abc123]' });

    await expect(registerForPush(api)).resolves.toBe('registered');

    expect(Notifications.getExpoPushTokenAsync).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'test-project-id' }));
    expect(api.registerDevice).toHaveBeenCalledTimes(1);
    expect(api.registerDevice).toHaveBeenCalledWith(
      expect.objectContaining({ push_token: 'ExponentPushToken[abc123]', platform: 'ios' }),
    );
  });

  it('asks for permission when it is undetermined and registers after consent', async () => {
    const { Notifications, registerForPush, api } = setup();
    Notifications.getPermissionsAsync.mockResolvedValue({ status: 'undetermined', granted: false, canAskAgain: true });
    Notifications.requestPermissionsAsync.mockResolvedValue(granted);
    Notifications.getExpoPushTokenAsync.mockResolvedValue({ data: 'ExponentPushToken[fresh]' });

    await expect(registerForPush(api)).resolves.toBe('registered');

    expect(Notifications.requestPermissionsAsync).toHaveBeenCalled();
    expect(api.registerDevice).toHaveBeenCalledWith(
      expect.objectContaining({ push_token: 'ExponentPushToken[fresh]', platform: 'ios' }),
    );
  });

  it('when the user denies permission it does nothing and returns denied', async () => {
    const { Notifications, registerForPush, api } = setup();
    Notifications.getPermissionsAsync.mockResolvedValue({ status: 'undetermined', granted: false, canAskAgain: true });
    Notifications.requestPermissionsAsync.mockResolvedValue(denied);

    await expect(registerForPush(api)).resolves.toBe('denied');

    expect(Notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(api.registerDevice).not.toHaveBeenCalled();
  });

  it('when permission was already denied it does nothing and returns denied', async () => {
    const { Notifications, registerForPush, api } = setup();
    Notifications.getPermissionsAsync.mockResolvedValue(denied);
    Notifications.requestPermissionsAsync.mockResolvedValue(denied);

    await expect(registerForPush(api)).resolves.toBe('denied');

    expect(Notifications.getExpoPushTokenAsync).not.toHaveBeenCalled();
    expect(api.registerDevice).not.toHaveBeenCalled();
  });

  it('when getting the token fails it returns unavailable without registering or throwing', async () => {
    const { Notifications, registerForPush, api } = setup();
    Notifications.getPermissionsAsync.mockResolvedValue(granted);
    Notifications.requestPermissionsAsync.mockResolvedValue(granted);
    Notifications.getExpoPushTokenAsync.mockRejectedValue(new Error('No "projectId" found'));

    await expect(registerForPush(api)).resolves.toBe('unavailable');

    expect(api.registerDevice).not.toHaveBeenCalled();
  });

  it('without an EAS projectId it returns unavailable and does not register', async () => {
    const { Notifications, registerForPush, api } = setup({
      constants: { expoConfig: { extra: {} }, easConfig: null },
    });
    Notifications.getPermissionsAsync.mockResolvedValue(granted);
    Notifications.requestPermissionsAsync.mockResolvedValue(granted);
    Notifications.getExpoPushTokenAsync.mockResolvedValue({ data: 'ExponentPushToken[should-not-be-used]' });

    await expect(registerForPush(api)).resolves.toBe('unavailable');

    expect(api.registerDevice).not.toHaveBeenCalled();
  });
});
