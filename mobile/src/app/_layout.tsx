import React, { useEffect, useMemo, useState } from 'react';
import { Stack, router } from 'expo-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createApiClient } from '../api/client';
import { ApiProvider } from '../api/ApiProvider';
import { AuthProvider } from '../auth/AuthProvider';
import { DevAuthAdapter } from '../auth/DevAuthAdapter';
import { OcrDraftProvider } from '../ocr/OcrDraftProvider';

const API_URL = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000';

export default function RootLayout() {
  const auth = useMemo(() => new DevAuthAdapter(), []);
  const queryClient = useMemo(() => new QueryClient(), []);
  const api = useMemo(
    () =>
      createApiClient({
        baseUrl: API_URL,
        getToken: () => auth.getToken(),
        onUnauthenticated: () => {
          void auth.signOut().then(() => router.replace('/sign-in'));
        },
      }),
    [auth],
  );
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let active = true;
    void auth.getToken().then((token) => {
      if (!active) return;
      setReady(true);
      if (!token) router.replace('/sign-in');
    });
    return () => {
      active = false;
    };
  }, [auth]);

  if (!ready) return null;

  return (
    <QueryClientProvider client={queryClient}>
      <ApiProvider api={api}>
        <AuthProvider auth={auth}>
          <OcrDraftProvider>
            <Stack screenOptions={{ headerShown: false }} />
          </OcrDraftProvider>
        </AuthProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
}
