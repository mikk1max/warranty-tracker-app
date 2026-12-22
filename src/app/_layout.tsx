import React, { useEffect, useMemo, useState } from 'react';
import { Stack, router } from 'expo-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createApiClient } from '../api/client';
import { ApiProvider } from '../api/ApiProvider';
import { AuthProvider } from '../auth/AuthProvider';
import { SupabaseAuthAdapter } from '../auth/SupabaseAuthAdapter';
import { OcrDraftProvider } from '../ocr/OcrDraftProvider';

import { createSupabase } from '../supabase';

export default function RootLayout() {
  const supabase = useMemo(() => createSupabase(), []);
  const auth = useMemo(() => new SupabaseAuthAdapter(supabase), [supabase]);
  const queryClient = useMemo(() => new QueryClient(), []);
  const api = useMemo(
    () =>
      createApiClient({
        supabase,
        onUnauthenticated: async () => {
          try {
            await auth.signOut();
          } finally {
            router.replace('/sign-in');
          }
        },
      }),
    [supabase, auth],
  );
  const [ready, setReady] = useState(false);

  useEffect(() => {
    let active = true;
    void auth.getSession().then((session) => {
      if (!active) return;
      setReady(true);
      if (!session) router.replace('/sign-in');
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
