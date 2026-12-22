import React from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { ApiError } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { theme } from '../theme';

export function RepairHistoryScreen({ productId }: { productId: number | string }) {
  const api = useApi();
  const query = useQuery({ queryKey: ['repairs', String(productId)], queryFn: () => api.listRepairs(Number(productId)) });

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

  return (
    <SafeAreaView style={styles.container}>
      <FlatList
        contentContainerStyle={styles.content}
        data={query.data}
        keyExtractor={(r) => String(r.repair_id)}
        ListHeaderComponent={
          <Pressable accessibilityRole="button" style={styles.primary} onPress={() => router.push(`/products/${productId}/repairs/new`)}>
            <Text style={styles.primaryText}>Add Repair</Text>
          </Pressable>
        }
        ListEmptyComponent={<Text style={styles.muted}>No repairs yet</Text>}
        renderItem={({ item }) => (
          <View testID={`repair-${item.repair_id}`} style={styles.item}>
            <Text style={styles.date}>{item.repair_date}</Text>
            {item.cost !== null ? <Text style={styles.value}>{`Cost: ${item.cost}`}</Text> : null}
            {item.description ? <Text style={styles.value}>{item.description}</Text> : null}
            {item.service_center ? <Text style={styles.muted}>{item.service_center}</Text> : null}
          </View>
        )}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  loader: { flex: 1 },
  content: { padding: theme.spacing.md, gap: theme.spacing.md },
  item: { gap: theme.spacing.xs, padding: theme.spacing.md, backgroundColor: theme.colors.surface, borderRadius: theme.radius },
  date: { fontSize: 16, fontWeight: '600', color: theme.colors.text },
  value: { fontSize: 16, color: theme.colors.text },
  muted: { fontSize: 14, color: theme.colors.muted },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
});
