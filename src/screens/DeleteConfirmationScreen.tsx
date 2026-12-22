import React, { useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { ApiError } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { theme } from '../theme';

export function DeleteConfirmationScreen({ productId }: { productId: number | string }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<Pick<ApiError, 'code' | 'message'> | null>(null);
  const busy = useRef(false);

  const confirm = async () => {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setError(null);
    try {
      await api.deleteProduct(Number(productId));
      queryClient.removeQueries({ queryKey: ['product', String(productId)] });
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      router.replace('/');
    } catch (e) {
      setError(e instanceof ApiError ? e : { code: 'UNKNOWN_ERROR', message: e instanceof Error ? e.message : 'Unexpected error' });
    } finally {
      busy.current = false;
      setPending(false);
    }
  };

  if (error) return <GeneralErrorScreen error={error} onRetry={() => void confirm()} />;

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.content}>
        <Text style={styles.text}>Are you sure? Deletes warranties, repairs and notification logs</Text>
        {pending ? (
          <ActivityIndicator />
        ) : (
          <Pressable accessibilityRole="button" style={styles.danger} onPress={() => void confirm()}>
            <Text style={styles.dangerText}>Confirm delete</Text>
          </Pressable>
        )}
        <Pressable accessibilityRole="button" style={styles.secondary} disabled={pending} onPress={() => router.back()}>
          <Text style={styles.secondaryText}>Cancel</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { flex: 1, justifyContent: 'center', padding: theme.spacing.lg, gap: theme.spacing.md },
  text: { fontSize: 18, color: theme.colors.text },
  danger: { backgroundColor: theme.colors.danger, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  dangerText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
  secondary: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  secondaryText: { color: theme.colors.text, fontSize: 16 },
});
