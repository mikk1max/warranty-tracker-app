import React, { createContext, useContext } from 'react';

export interface AuthAdapter {
  signIn(email: string, password: string): Promise<void>;
  signUp(email: string, password: string): Promise<void>;
  getSession(): Promise<{ userId: string } | null>;
  signOut(): Promise<void>;
}

const AuthContext = createContext<AuthAdapter | null>(null);

export function AuthProvider({ auth, children }: { auth: AuthAdapter; children: React.ReactNode }) {
  return <AuthContext.Provider value={auth}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthAdapter {
  const auth = useContext(AuthContext);
  if (!auth) throw new Error('useAuth must be used within AuthProvider');
  return auth;
}
