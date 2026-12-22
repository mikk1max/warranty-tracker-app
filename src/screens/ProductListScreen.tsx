import React from 'react';
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { ApiError } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { useAuth } from '../auth/AuthProvider';
import { theme } from '../theme';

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
  const query = useQuery({ queryKey: ['products'], queryFn: () => api.listProducts() });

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
      {query.isPending ? (
        <ActivityIndicator style={styles.center} />
      ) : (
        <FlatList
          data={query.data}
          keyExtractor={(p) => String(p.product_id)}
          contentContainerStyle={styles.list}
          ListEmptyComponent={<Text style={styles.empty}>No products yet</Text>}
          renderItem={({ item }) => (
            <Pressable style={styles.card} onPress={() => router.push(`/products/${item.product_id}`)}>
              <Text style={styles.title}>{item.brand}</Text>
              <Text style={styles.sub}>{item.model}</Text>
              <Text style={styles.sub}>{item.purchase_date}</Text>
            </Pressable>
          )}
        />
      )}
      <View style={styles.footer}>
        {signOutButton}
        <Pressable accessibilityRole="button" style={styles.primary} onPress={() => router.push('/products/new')}>
          <Text style={styles.primaryText}>Add Product</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  center: { flex: 1 },
  list: { padding: theme.spacing.md, gap: theme.spacing.sm },
  empty: { textAlign: 'center', color: theme.colors.muted, fontSize: 16, marginTop: theme.spacing.lg },
  card: { backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, borderWidth: 1, borderColor: theme.colors.border },
  title: { fontSize: 18, fontWeight: '600', color: theme.colors.text },
  sub: { fontSize: 14, color: theme.colors.muted },
  footer: { padding: theme.spacing.md },
  signOut: { padding: theme.spacing.md, alignItems: 'center' },
  signOutText: { color: theme.colors.muted, fontSize: 16 },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
});
