import React from 'react';
import { render } from '@testing-library/react-native';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiProvider } from '../api/ApiProvider';
import type { ApiClient, OcrDraft } from '../api/types';
import { AuthProvider, type AuthAdapter } from '../auth/AuthProvider';
import { OcrDraftProvider } from '../ocr/OcrDraftProvider';

const API_METHODS = [
  'listProducts',
  'getProduct',
  'createProduct',
  'updateProduct',
  'deleteProduct',
  'listRepairs',
  'createRepair',
  'registerDevice',
  'createOcrDraft',
  'discardOcrDraft',
  'createExport',
] as const;

export function renderWithProviders(
  ui: React.ReactElement,
  options: { api?: Partial<ApiClient>; auth?: Partial<AuthAdapter>; draft?: OcrDraft | null } = {},
) {
  const api = Object.fromEntries(
    API_METHODS.map((name) => [
      name,
      () => Promise.reject(new Error(`ApiClient.${name} was called but not provided in renderWithProviders`)),
    ]),
  ) as unknown as ApiClient;
  Object.assign(api, options.api);
  const auth: AuthAdapter = {
    signIn: async () => {},
    signUp: async () => {},
    getSession: async () => ({ userId: 'test-user' }),
    signOut: async () => {},
  };
  const custom = options.auth as Record<string, unknown> | undefined;
  if (custom) {
    for (const key of ['signIn', 'signUp', 'getSession', 'signOut'] as const) {
      const fn = custom[key];
      if (typeof fn === 'function') auth[key] = fn.bind(custom) as never;
    }
  }
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ApiProvider api={api}>
        <AuthProvider auth={auth}>
          <OcrDraftProvider initialDraft={options.draft ?? null}>{ui}</OcrDraftProvider>
        </AuthProvider>
      </ApiProvider>
    </QueryClientProvider>,
  );
}
