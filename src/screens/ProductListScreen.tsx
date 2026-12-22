import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { ApiError, type ListProductsParams, type ProductListItem } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { useAuth } from '../auth/AuthProvider';
import { theme } from '../theme';

const STATES = [
  ['all', 'All'],
  ['active', 'Active'],
  ['expiring_soon', 'Expiring soon'],
  ['expired', 'Expired'],
] as const;
const SORTS = [
  ['nearest_expiry', 'Nearest expiry'],
  ['purchase_date', 'Purchase date'],
  ['brand', 'Brand'],
] as const;
const BADGE_LABEL = { active: 'Active', expiring_soon: 'Expiring soon', expired: 'Expired' } as const;

function daysText(days: number): string {
  if (days < 0) {
    const n = -days;
    return `Expired ${n} ${n === 1 ? 'day' : 'days'} ago`;
  }
  return `${days} ${days === 1 ? 'day' : 'days'} remaining`;
}

function optimisticRows(items: ProductListItem[] | undefined, state: string, search: string) {
  if (!items) return items;
  const needle = search.toLowerCase();
  return items.filter(
    (i) =>
      (state === 'all' || i.badge === state) &&
      (!needle || `${i.brand} ${i.model}`.toLowerCase().includes(needle)),
  );
}

export function ProductListScreen() {
  const api = useApi();
  const auth = useAuth();
  const signOut = async () => {
    await auth.signOut();
    router.replace('/sign-in');
  };
  const signOutButton = (
    <Pressable accessibilityRole="button" accessibilityLabel="Sign out" style={styles.signOut} onPress={() => void signOut()}>
      <Text style={styles.signOutText}>Sign out</Text>
    </Pressable>
  );
  const [state, setState] = useState<NonNullable<ListProductsParams['state']>>('all');
  const [sort, setSort] = useState<NonNullable<ListProductsParams['sort']>>('nearest_expiry');
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);
  const query = useQuery({
    queryKey: ['products', state, sort, q],
    queryFn: () => api.listProducts({ state, sort, ...(q ? { q } : {}) }),
  });
  const lastData = useRef<ProductListItem[] | undefined>(undefined);
  if (query.data) lastData.current = query.data;
  const [selected, setSelected] = useState<number[]>([]);
  const toggle = (id: number) => setSelected((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const pending = !query.data || search.trim() !== q;
  const rows = pending ? optimisticRows(query.data ?? lastData.current, state, search.trim()) : query.data;
  const exportIds = () => {
    const all = rows ?? [];
    const chosen = all.filter((i) => selected.includes(i.product_id));
    return (chosen.length ? chosen : all).map((i) => i.product_id);
  };
  if (query.isError) {
    const e = query.error;
    const error = e instanceof ApiError ? e : { code: 'UNKNOWN_ERROR', message: e instanceof Error ? e.message : 'Unexpected error' };
    return (
      <View style={styles.container}>
        <GeneralErrorScreen error={error} onRetry={() => void query.refetch()} />
        {signOutButton}
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.controls}>
        <TextInput
          accessibilityLabel="Search"
          placeholder="Search"
          style={styles.search}
          value={search}
          onChangeText={setSearch}
          autoCapitalize="none"
        />
        <View style={styles.row}>
          {STATES.map(([v, label]) => (
            <Pressable
              key={v}
              testID={`filter-state-${v}`}
              accessibilityRole="button"
              accessibilityState={{ selected: state === v }}
              style={[styles.chip, state === v && styles.chipOn]}
              onPress={() => setState(v)}
            >
              <Text style={styles.chipText}>{label}</Text>
            </Pressable>
          ))}
        </View>
        <View style={styles.row}>
          {SORTS.map(([v, label]) => (
            <Pressable
              key={v}
              testID={`sort-${v}`}
              accessibilityRole="button"
              accessibilityState={{ selected: sort === v }}
              style={[styles.chip, sort === v && styles.chipOn]}
              onPress={() => setSort(v)}
            >
              <Text style={styles.chipText}>{label}</Text>
            </Pressable>
          ))}
        </View>
      </View>
      {!rows ? (
        <ActivityIndicator style={styles.center} />
      ) : (
        <ScrollView contentContainerStyle={styles.list}>
          {rows.length === 0 ? <Text style={styles.empty}>No products yet</Text> : null}
          {rows.map((item) => (
            <Pressable key={item.product_id} style={styles.card} onPress={() => router.push(`/products/${item.product_id}`)}>
              <Pressable
                testID={`select-${item.product_id}`}
                accessibilityRole="checkbox"
                accessibilityLabel={`Select ${item.brand} ${item.model}`}
                accessibilityState={{ checked: selected.includes(item.product_id) }}
                style={[styles.checkbox, selected.includes(item.product_id) && styles.checkboxOn]}
                onPress={() => toggle(item.product_id)}
              />
              <Text style={styles.title}>{item.brand}</Text>
              <Text style={styles.sub}>{item.model}</Text>
              <Text style={styles.sub}>{item.purchase_date}</Text>
              <Text testID={`badge-${item.product_id}`} style={styles.sub}>{BADGE_LABEL[item.badge]}</Text>
              <Text testID={`days-remaining-${item.product_id}`} style={styles.sub}>{daysText(item.days_remaining)}</Text>
            </Pressable>
          ))}
        </ScrollView>
      )}
      <View style={styles.footer}>
        {signOutButton}
        <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => router.push(`/export?ids=${exportIds().join(',')}`)}>
          <Text style={styles.secondaryText}>Export</Text>
        </Pressable>
        <Pressable accessibilityRole="button" style={styles.primary} onPress={() => router.push('/products/new')}>
          <Text style={styles.primaryText}>Add Product</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  controls: { padding: theme.spacing.md, gap: theme.spacing.sm },
  search: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.radius, padding: theme.spacing.sm, backgroundColor: theme.colors.surface },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing.sm },
  chip: { borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.radius, paddingVertical: 6, paddingHorizontal: 10 },
  chipOn: { backgroundColor: theme.colors.surface, borderColor: theme.colors.primary },
  chipText: { color: theme.colors.text },
  center: { flex: 1 },
  list: { padding: theme.spacing.md, gap: theme.spacing.sm },
  empty: { textAlign: 'center', color: theme.colors.muted, fontSize: 16, marginTop: theme.spacing.lg },
  card: { backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, borderWidth: 1, borderColor: theme.colors.border },
  title: { fontSize: 18, fontWeight: '600', color: theme.colors.text },
  sub: { fontSize: 14, color: theme.colors.muted },
  checkbox: { width: 24, height: 24, borderWidth: 2, borderColor: theme.colors.border, borderRadius: 4, marginBottom: theme.spacing.sm },
  checkboxOn: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  secondary: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center', marginBottom: theme.spacing.sm },
  secondaryText: { color: theme.colors.text, fontSize: 16 },
  footer: { padding: theme.spacing.md },
  signOut: { padding: theme.spacing.md, alignItems: 'center' },
  signOutText: { color: theme.colors.muted, fontSize: 16 },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
});
