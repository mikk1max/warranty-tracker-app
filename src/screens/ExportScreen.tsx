import React, { useState } from 'react';
import { ActivityIndicator, Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useQueries } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { ApiError } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { theme } from '../theme';

type Format = 'pdf' | 'csv';
const FORMATS: { value: Format; label: string }[] = [
  { value: 'pdf', label: 'PDF' },
  { value: 'csv', label: 'CSV' },
];

function toError(e: unknown): Pick<ApiError, 'code' | 'message'> {
  if (e instanceof ApiError) return e;
  return { code: 'UNKNOWN_ERROR', message: e instanceof Error ? e.message : 'Unexpected error' };
}

export function ExportScreen({ productIds }: { productIds: number[] }) {
  const api = useApi();
  const [format, setFormat] = useState<Format>('pdf');
  const [busy, setBusy] = useState(false);
  const [empty, setEmpty] = useState(productIds.length === 0);
  const [exportError, setExportError] = useState<Pick<ApiError, 'code' | 'message'> | null>(null);

  const queries = useQueries({
    queries: productIds.map((id) => ({
      queryKey: ['product', String(id)],
      queryFn: () => api.getProduct(id),
    })),
  });

  const failed = queries.find((q) => q.isError);
  if (failed) {
    return <GeneralErrorScreen error={toError(failed.error)} onRetry={() => queries.forEach((q) => q.isError && void q.refetch())} />;
  }

  const run = async () => {
    if (busy) return;
    setBusy(true);
    setExportError(null);
    try {
      const res = await api.createExport({ product_ids: productIds, format });
      setEmpty(false);
      await Linking.openURL(res.download_url);
    } catch (e) {
      if (e instanceof ApiError && e.code === 'EXPORT_EMPTY') setEmpty(true);
      else setExportError(toError(e));
    } finally {
      setBusy(false);
    }
  };

  if (exportError) return <GeneralErrorScreen error={exportError} onRetry={() => void run()} />;

  const loading = queries.some((q) => q.isPending);
  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Export</Text>
        {loading ? <ActivityIndicator /> : null}
        {queries.map((q, i) =>
          q.data ? (
            <View key={productIds[i]} testID={`export-summary-${productIds[i]}`} style={styles.card}>
              <Text style={styles.name}>{`${q.data.brand} ${q.data.model ?? ''}`.trim()}</Text>
              <Text style={styles.sub}>{`Purchased ${q.data.purchase_date}`}</Text>
              {q.data.warranties.map((w) => (
                <Text key={w.type} style={styles.sub}>{`${w.type === 'commercial' ? 'Commercial' : 'Statutory'} warranty expires ${w.expiry_date}`}</Text>
              ))}
              {q.data.last_service_date ? <Text style={styles.sub}>{`Last service ${q.data.last_service_date}`}</Text> : null}
            </View>
          ) : null,
        )}
        <View style={styles.row}>
          {FORMATS.map((f) => (
            <Pressable
              key={f.value}
              testID={`format-${f.value}`}
              accessibilityRole="button"
              accessibilityState={{ selected: format === f.value }}
              style={[styles.chip, format === f.value && styles.chipOn]}
              onPress={() => setFormat(f.value)}
            >
              <Text style={styles.chipText}>{f.label}</Text>
            </Pressable>
          ))}
        </View>
        {empty ? <Text style={styles.empty}>Nothing to export</Text> : null}
        <Pressable accessibilityRole="button" disabled={busy} style={styles.primary} onPress={() => void run()}>
          <Text style={styles.primaryText}>Download</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing.md, gap: theme.spacing.md },
  title: { fontSize: 24, fontWeight: '700', color: theme.colors.text },
  card: { backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, borderWidth: 1, borderColor: theme.colors.border },
  name: { fontSize: 18, fontWeight: '600', color: theme.colors.text },
  sub: { fontSize: 14, color: theme.colors.muted },
  row: { flexDirection: 'row', gap: theme.spacing.sm },
  chip: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.radius, paddingVertical: 6, paddingHorizontal: 10 },
  chipOn: { backgroundColor: theme.colors.surface, borderColor: theme.colors.primary },
  chipText: { color: theme.colors.text },
  empty: { color: theme.colors.danger, fontSize: 16 },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
});
