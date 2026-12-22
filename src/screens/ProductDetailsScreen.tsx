import React from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { ApiError, type Warranty } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { theme } from '../theme';

function Field({ label, value }: { label: string; value: string | null }) {
  if (!value) return null;
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.value}>{value}</Text>
    </View>
  );
}

const STATE_LABEL = { active: 'Active', expiring_soon: 'Expiring soon', expired: 'Expired' } as const;

function WarrantyBlock({ w, title }: { w: Warranty; title: string }) {
  return (
    <View testID={`warranty-${w.type}`} style={styles.field}>
      <Text style={styles.label}>{title}</Text>
      <Text style={styles.value}>{STATE_LABEL[w.state] ?? w.state}</Text>
      <Text style={styles.value}>{`Expires ${w.expiry_date}`}</Text>
      <Text style={styles.label}>{`${w.period_months} months`}</Text>
      {w.terms ? <Text style={styles.value}>{w.terms}</Text> : null}
    </View>
  );
}

export function ProductDetailsScreen({ productId }: { productId: number | string }) {
  const api = useApi();
  const query = useQuery({ queryKey: ['product', String(productId)], queryFn: () => api.getProduct(Number(productId)) });

  if (query.isError) {
    const e = query.error;
    const error = e instanceof ApiError ? e : { code: 'UNKNOWN_ERROR', message: e instanceof Error ? e.message : 'Unexpected error' };
    return <GeneralErrorScreen error={error} onRetry={() => void query.refetch()} />;
  }
  if (query.isPending) {
    return (
      <SafeAreaView style={styles.container}>
        <ActivityIndicator style={styles.loader} />
      </SafeAreaView>
    );
  }

  const p = query.data;
  const commercial = p.warranties.find((w) => w.type === 'commercial');
  const statutory = p.warranties.find((w) => w.type === 'statutory');
  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>{p.brand}</Text>
        <Field label="Model" value={p.model} />
        <Field label="Serial number" value={p.serial_number} />
        <Field label="Store" value={p.store_name} />
        <Field label="Purchase date" value={p.purchase_date} />
        {commercial ? (
          <WarrantyBlock w={commercial} title="Commercial warranty" />
        ) : (
          <Text style={styles.value}>No commercial warranty</Text>
        )}
        {statutory ? <WarrantyBlock w={statutory} title="Statutory warranty" /> : null}
        {p.receipt_url ? (
          <Image testID="receipt-preview" source={{ uri: p.receipt_url }} style={styles.receipt} resizeMode="contain" />
        ) : null}
        {p.last_service_date ? (
          <View testID="last-service-date" style={styles.field}>
            <Text style={styles.label}>Last service date</Text>
            <Text style={styles.value}>{p.last_service_date}</Text>
          </View>
        ) : null}
        <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => router.push(`/products/${p.product_id}/repairs`)}>
          <Text style={styles.secondaryText}>Go to Repair History</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => router.push(`/export?ids=${p.product_id}`)}>
          <Text style={styles.secondaryText}>Export</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.primary} onPress={() => router.push(`/products/${p.product_id}/edit`)}>
          <Text style={styles.primaryText}>Edit Product</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.danger} onPress={() => router.push(`/products/${p.product_id}/delete`)}>
          <Text style={styles.dangerText}>Delete Product</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  loader: { flex: 1 },
  content: { padding: theme.spacing.md, gap: theme.spacing.md },
  title: { fontSize: 24, fontWeight: '700', color: theme.colors.text },
  field: { gap: theme.spacing.xs },
  label: { fontSize: 12, color: theme.colors.muted },
  value: { fontSize: 16, color: theme.colors.text },
  receipt: { width: '100%', height: 240, backgroundColor: theme.colors.surface },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
  secondary: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  secondaryText: { color: theme.colors.text, fontSize: 16 },
  danger: { borderWidth: 1, borderColor: theme.colors.danger, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  dangerText: { color: theme.colors.danger, fontSize: 16, fontWeight: '600' },
});
