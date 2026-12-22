import React, { useEffect, useMemo, useState } from 'react';
import { Stack, router } from 'expo-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createApiClient } from '../api/client';
import { ApiProvider } from '../api/ApiProvider';
import { AuthProvider } from '../auth/AuthProvider';
import { SupabaseAuthAdapter } from '../auth/SupabaseAuthAdapter';
import { OcrDraftProvider } from '../ocr/OcrDraftProvider';

import { createSupabase } from '../supabase';
import { registerForPush } from '../push/register';
import { useNotificationNavigation } from '../push/useNotificationNavigation';

function PushMount({ api }: { api: ReturnType<typeof createApiClient> }) {
  useNotificationNavigation();
  useEffect(() => {
    void registerForPush(api).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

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
  const [userId, setUserId] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void auth.getSession().then((session) => {
      if (!active) return;
      setReady(true);
      if (session) setUserId((prev) => prev ?? session.userId);
      else router.replace('/sign-in');
    });
    const sub = supabase.auth.onAuthStateChange?.((_event: string, session: { user?: { id?: string } } | null) => {
      if (!active) return;
      setUserId(session ? (session.user?.id ?? 'session') : null);
    });
    return () => {
      active = false;
      sub?.data?.subscription?.unsubscribe?.();
    };
  }, [auth, supabase]);

  if (!ready) return null;

  return (
    <QueryClientProvider client={queryClient}>
      <ApiProvider api={api}>
        <AuthProvider auth={auth}>
          <OcrDraftProvider>
            {userId ? <PushMount key={userId} api={api} /> : null}
            <Stack screenOptions={{ headerShown: false }} />
          </OcrDraftProvider>
        </AuthProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
}
