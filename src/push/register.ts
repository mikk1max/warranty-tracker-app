import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import Constants from 'expo-constants';

export type PushResult = 'registered' | 'denied' | 'unavailable';

export async function registerForPush(api: {
  registerDevice(input: { push_token: string; platform: 'ios' | 'android' }): Promise<void>;
}): Promise<PushResult> {
  let perm = await Notifications.getPermissionsAsync();
  if (!perm.granted) perm = await Notifications.requestPermissionsAsync();
  if (!perm.granted) return 'denied';

  const projectId = Constants?.expoConfig?.extra?.eas?.projectId ?? Constants?.easConfig?.projectId;
  if (!projectId && !Constants?.easConfig) return 'unavailable';

  let token: string;
  try {
    token = (await Notifications.getExpoPushTokenAsync({ projectId })).data;
  } catch {
    return 'unavailable';
  }
  await api.registerDevice({ push_token: token, platform: Platform.OS === 'android' ? 'android' : 'ios' });
  return 'registered';
}
