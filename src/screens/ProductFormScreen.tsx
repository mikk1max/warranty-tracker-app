import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../api/ApiProvider';
import { useOcrDraft } from '../ocr/OcrDraftProvider';
import { ApiError, type ApiErrorField, type FileInput } from '../api/types';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { theme } from '../theme';

type Props = { mode: 'add' } | { mode: 'edit'; productId: number | string };
type Values = { brand: string; model: string; serial_number: string; store_name: string; purchase_date: string; commercial_period_months: string; commercial_terms: string };
type Errors = Partial<Record<keyof Values | 'receipt', string>>;
type ShownError = Pick<ApiError, 'code' | 'message'>;

const EMPTY: Values = { brand: '', model: '', serial_number: '', store_name: '', purchase_date: '', commercial_period_months: '', commercial_terms: '' };
const FIELDS: { key: keyof Values; label: string }[] = [
  { key: 'brand', label: 'Brand' },
  { key: 'model', label: 'Model' },
  { key: 'serial_number', label: 'Serial number' },
  { key: 'store_name', label: 'Store' },
  { key: 'purchase_date', label: 'Purchase date' },
  { key: 'commercial_period_months', label: 'Commercial warranty period (months)' },
  { key: 'commercial_terms', label: 'Commercial warranty terms' },
];

function isCalendarDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

function validate(v: Values, needsReceipt: boolean, hasReceipt: boolean): Errors {
  const e: Errors = {};
  if (!v.brand.trim()) e.brand = 'Brand is required';
  if (!v.model.trim()) e.model = 'Model is required';
  if (!isCalendarDate(v.purchase_date.trim())) e.purchase_date = 'Purchase date must be a valid date in YYYY-MM-DD format';
  const period = v.commercial_period_months.trim();
  if (period) {
    const n = Number(period);
    if (!/^\d+$/.test(period) || n < 1 || n > 120) {
      e.commercial_period_months = 'Commercial period must be an integer between 1 and 120';
    }
  } else if (needsReceipt && v.commercial_terms.trim()) {
    e.commercial_terms = 'Commercial terms require a warranty period';
  }
  if (needsReceipt && !hasReceipt) e.receipt = 'Receipt photo is required';
  return e;
}

function toShownError(e: unknown): ShownError {
  if (e instanceof ApiError) return e;
  return { code: 'UNKNOWN_ERROR', message: e instanceof Error ? e.message : 'Unexpected error' };
}

function receiptFile(asset: ImagePicker.ImagePickerAsset): FileInput {
  const type = asset.mimeType ?? 'image/jpeg';
  const ext = type.split('/')[1] ?? 'jpg';
  return { uri: asset.uri, name: asset.fileName ?? `receipt.${ext}`, type };
}

export function ProductFormScreen(props: Props) {
  const api = useApi();
  const queryClient = useQueryClient();
  const { draft, clear: clearDraft } = useOcrDraft();
  const isEdit = props.mode === 'edit';
  const productId = props.mode === 'edit' ? props.productId : undefined;

  const [values, setValues] = useState<Values>(EMPTY);
  const [errors, setErrors] = useState<Errors>({});
  const [receipt, setReceipt] = useState<FileInput | null>(null);
  const [pending, setPending] = useState(false);
  const [requestError, setRequestError] = useState<ShownError | null>(null);
  const busy = useRef(false);
  const prefilled = useRef(false);

  const query = useQuery({
    queryKey: ['product', String(productId)],
    queryFn: () => api.getProduct(Number(productId)),
    enabled: isEdit,
  });

  useEffect(() => {
    if (!isEdit || prefilled.current || !query.data) return;
    prefilled.current = true;
    const p = query.data;
    const commercial = p.warranties.find((w) => w.type === 'commercial');
    setValues({
      brand: p.brand,
      model: p.model,
      serial_number: p.serial_number ?? '',
      store_name: p.store_name ?? '',
      purchase_date: p.purchase_date,
      commercial_period_months: commercial ? String(commercial.period_months) : '',
      commercial_terms: commercial?.terms ?? '',
    });
  }, [isEdit, query.data]);

  const draftId = !isEdit && draft ? draft.draft_id : null;
  useEffect(() => {
    if (isEdit || !draft) return;
    const x = draft.extracted_data;
    setValues((v) => ({
      ...v,
      brand: x.brand ?? v.brand,
      model: x.model ?? v.model,
      purchase_date: x.purchase_date ?? v.purchase_date,
      store_name: x.store_name ?? v.store_name,
    }));
    setErrors({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftId]);

  const setField =(key: keyof Values, value: string) => {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const attach = async (source: 'camera' | 'library') => {
    const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.8 };
    const perm =
      source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) return;
    const result =
      source === 'camera' ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
    if (result.canceled || !result.assets?.length) return;
    setReceipt(receiptFile(result.assets[0]));
    setErrors((e) => ({ ...e, receipt: undefined }));
  };

  const pickReceipt = () => {
    const take = () => void attach('camera');
    const choose = () => void attach('library');
    Alert.alert('Receipt photo', undefined, [
      { text: 'Take photo', onPress: take },
      { text: 'Choose from library', onPress: choose },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  const submit = async () => {
    if (busy.current) return;
    const found = validate(values, !isEdit, !!receipt || draftId !== null);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    busy.current = true;
    setPending(true);
    setRequestError(null);
    try {
      const brand = values.brand.trim();
      const model = values.model.trim();
      const serial = values.serial_number.trim();
      const store = values.store_name.trim();
      const purchase_date = values.purchase_date.trim();
      const periodText = values.commercial_period_months.trim();
      const period = periodText ? Number(periodText) : null;
      const terms = period === null ? '' : values.commercial_terms.trim();
      if (props.mode === 'edit') {
        await api.updateProduct(Number(props.productId), {
          brand,
          model,
          serial_number: serial || null,
          store_name: store || null,
          purchase_date,
          commercial_period_months: period,
          commercial_terms: terms || null,
        });
        void queryClient.invalidateQueries({ queryKey: ['product', String(props.productId)] });
        void queryClient.invalidateQueries({ queryKey: ['products'] });
        router.back();
      } else {
        const { product_id } = await api.createProduct({
          brand,
          model,
          purchase_date,
          ...(serial ? { serial_number: serial } : {}),
          ...(store ? { store_name: store } : {}),
          ...(period !== null ? { commercial_period_months: period } : {}),
          ...(period !== null && terms ? { commercial_terms: terms } : {}),
          ...(draftId !== null ? { draft_id: draftId } : receipt ? { receipt } : {}),
        });
        void queryClient.invalidateQueries({ queryKey: ['products'] });
        clearDraft();
        router.replace(`/products/${product_id}`);
      }
    } catch (e) {
      if (e instanceof ApiError && e.code === 'VALIDATION_ERROR' && e.fields?.length) {
        const next: Errors = {};
        e.fields.forEach((f: ApiErrorField) => {
          next[f.field as keyof Errors] = f.message;
        });
        setErrors(next);
      } else {
        setRequestError(toShownError(e));
      }
    } finally {
      busy.current = false;
      setPending(false);
    }
  };

  if (isEdit && query.isError) {
    return <GeneralErrorScreen error={toShownError(query.error)} onRetry={() => void query.refetch()} />;
  }
  if (requestError) return <GeneralErrorScreen error={requestError} onRetry={() => void submit()} />;
  if (isEdit && query.isPending) {
    return (
      <SafeAreaView style={styles.container}>
        <ActivityIndicator style={styles.loader} />
      </SafeAreaView>
    );
  }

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
                autoCapitalize={key === 'purchase_date' ? 'none' : 'sentences'}
                autoCorrect={false}
                placeholder={key === 'purchase_date' ? 'YYYY-MM-DD' : undefined}
                keyboardType={
                  key === 'purchase_date' ? 'numbers-and-punctuation' : key === 'commercial_period_months' ? 'number-pad' : 'default'
                }
              />
              {errors[key] ? <Text style={styles.error}>{errors[key]}</Text> : null}
            </View>
          ))}
          {!isEdit ? (
            <View style={styles.field}>
              <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => router.push('/ocr')}>
                <Text style={styles.secondaryText}>Scan Receipt</Text>
              </Pressable>
              {draft ? null : (
                <Pressable accessibilityRole="button" style={styles.secondary} onPress={pickReceipt}>
                  <Text style={styles.secondaryText}>{receipt ? 'Change receipt photo' : 'Add receipt photo'}</Text>
                </Pressable>
              )}
              {draft || receipt ? (
                <Image
                  testID="receipt-preview"
                  source={{ uri: draft ? draft.raw_image_url : receipt!.uri }}
                  style={styles.preview}
                  resizeMode="contain"
                />
              ) : null}
              {errors.receipt ? <Text style={styles.error}>{errors.receipt}</Text> : null}
            </View>
          ) : null}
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
  loader: { flex: 1 },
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
  preview: { width: '100%', height: 200, backgroundColor: theme.colors.surface },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
  secondary: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  secondaryText: { color: theme.colors.text, fontSize: 16 },
});
