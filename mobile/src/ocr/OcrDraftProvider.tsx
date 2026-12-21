import React, { createContext, useCallback, useContext, useMemo, useState } from 'react';
import type { OcrDraft } from '../api/types';

type OcrDraftState = { draft: OcrDraft | null; setDraft(d: OcrDraft): void; clear(): void };

const OcrDraftContext = createContext<OcrDraftState | null>(null);

export function OcrDraftProvider({
  initialDraft = null,
  children,
}: {
  initialDraft?: OcrDraft | null;
  children: React.ReactNode;
}) {
  const [draft, setDraftState] = useState<OcrDraft | null>(initialDraft);
  const setDraft = useCallback((d: OcrDraft) => setDraftState(d), []);
  const clear = useCallback(() => setDraftState(null), []);
  const value = useMemo(() => ({ draft, setDraft, clear }), [draft, setDraft, clear]);
  return <OcrDraftContext.Provider value={value}>{children}</OcrDraftContext.Provider>;
}

export function useOcrDraft(): OcrDraftState {
  const ctx = useContext(OcrDraftContext);
  if (!ctx) throw new Error('useOcrDraft must be used within OcrDraftProvider');
  return ctx;
}
