import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import type { ApiError } from '../api/types';
import { theme } from '../theme';

type Props = {
  error: Pick<ApiError, 'code' | 'message'>;
  onRetry: () => void;
  extraAction?: { label: string; onPress: () => void };
};

export function GeneralErrorScreen({ error, onRetry, extraAction }: Props) {
  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.content}>
        <Text style={styles.title}>Something went wrong</Text>
        <Text style={styles.code}>{error.code}</Text>
        <Text style={styles.message}>{error.message}</Text>
        <Pressable accessibilityRole="button" style={styles.primary} onPress={onRetry}>
          <Text style={styles.primaryText}>Retry</Text>
        </Pressable>
        {extraAction ? (
          <Pressable accessibilityRole="button" style={styles.secondary} onPress={extraAction.onPress}>
            <Text style={styles.secondaryText}>{extraAction.label}</Text>
          </Pressable>
        ) : null}
        <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => router.replace('/')}>
          <Text style={styles.secondaryText}>Back to Product list</Text>
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { flex: 1, justifyContent: 'center', padding: theme.spacing.lg, gap: theme.spacing.md },
  title: { fontSize: 22, fontWeight: '700', color: theme.colors.text },
  code: { fontSize: 14, fontWeight: '600', color: theme.colors.danger },
  message: { fontSize: 16, color: theme.colors.muted },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
  secondary: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius,
    padding: theme.spacing.md,
    alignItems: 'center',
  },
  secondaryText: { color: theme.colors.text, fontSize: 16 },
});
