import React, { useRef, useState } from 'react';
import { router } from 'expo-router';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useAuth } from '../auth/AuthProvider';
import { theme } from '../theme';

export function SignInScreen() {
  const auth = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  async function submit(action: 'signIn' | 'signUp') {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      await auth[action](email.trim(), password);
      router.replace('/');
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : 'Something went wrong. Try again.');
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <SafeAreaView style={styles.container}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text style={styles.title}>Warranty Tracker</Text>
          <TextInput
            accessibilityLabel="Email"
            placeholder="Email"
            style={styles.input}
            value={email}
            onChangeText={setEmail}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="email-address"
          />
          <TextInput
            accessibilityLabel="Password"
            placeholder="Password"
            style={styles.input}
            value={password}
            onChangeText={setPassword}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
          />
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <Pressable accessibilityRole="button" style={[styles.button, busy && styles.disabled]} onPress={() => submit('signIn')} disabled={busy}>
            <Text style={styles.buttonText}>Sign in</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={[styles.secondary, busy && styles.disabled]} onPress={() => submit('signUp')} disabled={busy}>
            <Text style={styles.secondaryText}>Create account</Text>
          </Pressable>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { flexGrow: 1, justifyContent: 'center', padding: theme.spacing.lg, gap: theme.spacing.md },
  title: { fontSize: 28, fontWeight: '700', color: theme.colors.text, marginBottom: theme.spacing.md },
  input: {
    backgroundColor: theme.colors.surface,
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.radius,
    padding: theme.spacing.md,
    fontSize: 16,
  },
  button: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  error: { color: theme.colors.danger, fontSize: 14 },
  secondary: { borderWidth: 1, borderColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  secondaryText: { color: theme.colors.primary, fontSize: 16, fontWeight: '600' },
  disabled: { opacity: 0.6 },
  buttonText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
});
