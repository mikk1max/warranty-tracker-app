import React from 'react';
import { StyleSheet, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { theme } from '../theme';

export function NotImplementedScreen({ title }: { title: string }) {
  return (
    <SafeAreaView style={styles.container}>
      <Text style={styles.text}>{title}</Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.background },
  text: { fontSize: 18, color: theme.colors.muted },
});
