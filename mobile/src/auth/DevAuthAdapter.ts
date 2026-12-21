import * as SecureStore from 'expo-secure-store';
import type { AuthAdapter } from './AuthProvider';

const TOKEN_KEY = 'warranty-tracker.auth-token';

export class DevAuthAdapter implements AuthAdapter {
  async signIn(email?: string): Promise<void> {
    await SecureStore.setItemAsync(TOKEN_KEY, `dev:${(email ?? '').trim()}`);
  }

  getToken(): Promise<string | null> {
    return SecureStore.getItemAsync(TOKEN_KEY);
  }

  async signOut(): Promise<void> {
    await SecureStore.deleteItemAsync(TOKEN_KEY);
  }
}
