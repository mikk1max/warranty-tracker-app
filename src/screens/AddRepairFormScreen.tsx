import React, { useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { ApiError, type ApiErrorField } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { theme } from '../theme';

type Key = 'repair_date' | 'description' | 'cost' | 'service_center';
type Values = Record<Key, string>;
type Errors = Partial<Record<Key, string>>;
type ShownError = Pick<ApiError, 'code' | 'message'>;

const FIELDS: { key: Key; label: string }[] = [
  { key: 'repair_date', label: 'Repair date' },
  { key: 'description', label: 'Description' },
  { key: 'cost', label: 'Cost' },
  { key: 'service_center', label: 'Service center' },
];

function isCalendarDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function validate(v: Values): Errors {
  const e: Errors = {};
  if (!isCalendarDate(v.repair_date.trim())) e.repair_date = 'Repair date must be a valid date in YYYY-MM-DD format';
  const cost = v.cost.trim();
  if (cost && (!/^\d+(\.\d{1,2})?$/.test(cost) || Number(cost) > 9999999.99)) {
    e.cost = 'Cost must be a number between 0 and 9999999.99 with at most 2 decimal places';
  }
  if (v.description.trim().length > 2000) e.description = 'Description must be at most 2000 characters';
  if (v.service_center.trim().length > 255) e.service_center = 'Service center must be at most 255 characters';
  return e;
}

export function AddRepairFormScreen({ productId }: { productId: number | string }) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Values>({ repair_date: '', description: '', cost: '', service_center: '' });
  const [errors, setErrors] = useState<Errors>({});
  const [pending, setPending] = useState(false);
  const [requestError, setRequestError] = useState<ShownError | null>(null);
  const busy = useRef(false);

  const setField = (key: Key, value: string) => {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const submit = async () => {
    if (busy.current) return;
    const found = validate(values);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    busy.current = true;
    setPending(true);
    setRequestError(null);
    try {
      const description = values.description.trim();
      const cost = values.cost.trim();
      const center = values.service_center.trim();
      await api.createRepair(Number(productId), {
        repair_date: values.repair_date.trim(),
        ...(description ? { description } : {}),
        ...(cost ? { cost: Number(cost) } : {}),
        ...(center ? { service_center: center } : {}),
      });
      void queryClient.invalidateQueries({ queryKey: ['repairs', String(productId)] });
      void queryClient.invalidateQueries({ queryKey: ['product', String(productId)] });
      router.back();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'VALIDATION_ERROR' && e.fields?.length) {
        const next: Errors = {};
        e.fields.forEach((f: ApiErrorField) => {
          next[f.field as Key] = f.message;
        });
        setErrors(next);
      } else {
        setRequestError(e instanceof ApiError ? e : { code: 'UNKNOWN_ERROR', message: e instanceof Error ? e.message : 'Unexpected error' });
      }
    } finally {
      busy.current = false;
      setPending(false);
    }
  };

  if (requestError) return <GeneralErrorScreen error={requestError} onRetry={() => void submit()} />;

  return (
    <SafeAreaView style={styles.container}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          {FIELDS.map(({ key, label }) => (
            <View key={key} style={styles.field}>
              <Text style={styles.label}>{label}</Text>
              <TextInput
                accessibilityLabel={label}
                style={styles.input}
                value={values[key]}
                onChangeText={(t) => setField(key, t)}
                autoCorrect={false}
                autoCapitalize={key === 'repair_date' || key === 'cost' ? 'none' : 'sentences'}
                placeholder={key === 'repair_date' ? 'YYYY-MM-DD' : undefined}
                keyboardType={key === 'repair_date' ? 'numbers-and-punctuation' : key === 'cost' ? 'decimal-pad' : 'default'}
              />
              {errors[key] ? <Text style={styles.error}>{errors[key]}</Text> : null}
            </View>
          ))}
          <Pressable accessibilityRole="button" style={styles.primary} disabled={pending} onPress={() => void submit()}>
            {pending ? <ActivityIndicator color={theme.colors.primaryText} /> : <Text style={styles.primaryText}>Submit</Text>}
          </Pressable>
          <Pressable accessibilityRole="button" style={styles.secondary} disabled={pending} onPress={() => router.back()}>
            <Text style={styles.secondaryText}>Cancel</Text>
          </Pressable>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  flex: { flex: 1 },
  content: { padding: theme.spacing.md, gap: theme.spacing.md },
  field: { gap: theme.spacing.xs },
  label: { fontSize: 12, color: theme.colors.muted },
  input: {
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.surface,
    borderRadius: theme.radius,
    padding: theme.spacing.sm,
    fontSize: 16,
    color: theme.colors.text,
  },
  error: { color: theme.colors.danger, fontSize: 13 },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
  secondary: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  secondaryText: { color: theme.colors.text, fontSize: 16 },
});
