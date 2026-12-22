import React, { useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import { useApi } from '../api/ApiProvider';
import { ApiError, type FileInput, type OcrDraft } from '../api/types';
import { useOcrDraft } from '../ocr/OcrDraftProvider';
import { GeneralErrorScreen } from './GeneralErrorScreen';
import { theme } from '../theme';

const INLINE_CODES = ['IMAGE_INVALID', 'OCR_FAILED', 'OCR_UNREADABLE'];
const INLINE_MESSAGES: Record<string, string> = {
  IMAGE_INVALID: 'The image could not be used. Try another photo.',
  OCR_FAILED: 'Text recognition failed. Try again or fill the form manually.',
  OCR_UNREADABLE: 'The receipt is unreadable. Try a clearer photo or fill the form manually.',
};
const FIELDS: { key: keyof OcrDraft['extracted_data']; label: string }[] = [
  { key: 'brand', label: 'Brand' },
  { key: 'model', label: 'Model' },
  { key: 'purchase_date', label: 'Purchase date' },
  { key: 'store_name', label: 'Store' },
];

type Failure = { code: string; message: string };

function toFile(asset: ImagePicker.ImagePickerAsset): FileInput {
  const type = asset.mimeType ?? 'image/jpeg';
  const ext = type.split('/')[1] ?? 'jpg';
  return { uri: asset.uri, name: asset.fileName ?? `receipt.${ext}`, type };
}

export function OcrScannerScreen() {
  const api = useApi();
  const { setDraft, clear } = useOcrDraft();
  const [image, setImage] = useState<FileInput | null>(null);
  const [draft, setLocalDraft] = useState<OcrDraft | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [scanning, setScanning] = useState(false);
  const busy = useRef(false);

  const scan = async (file: FileInput) => {
    if (busy.current) return;
    busy.current = true;
    setScanning(true);
    setFailure(null);
    try {
      setLocalDraft(await api.createOcrDraft(file));
    } catch (e) {
      if (e instanceof ApiError) setFailure({ code: e.code, message: e.message });
      else setFailure({ code: 'UNKNOWN_ERROR', message: e instanceof Error ? e.message : 'Unexpected error' });
    } finally {
      busy.current = false;
      setScanning(false);
    }
  };

  const pick = async (source: 'camera' | 'library') => {
    if (busy.current) return;
    const options: ImagePicker.ImagePickerOptions = { mediaTypes: ['images'], quality: 0.8 };
    const perm =
      source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) return;
    const result =
      source === 'camera' ? await ImagePicker.launchCameraAsync(options) : await ImagePicker.launchImageLibraryAsync(options);
    if (result.canceled || !result.assets?.length) return;
    const file = toFile(result.assets[0]);
    setImage(file);
    await scan(file);
  };

  const discardLocal = async () => {
    if (draft) {
      try {
        await api.discardOcrDraft(draft.draft_id);
      } catch {
        // best effort
      }
      clear();
    }
    router.back();
  };

  const confirm = () => {
    if (!draft) return;
    setDraft(draft);
    router.back();
  };

  if (failure && !INLINE_CODES.includes(failure.code)) {
    return (
      <GeneralErrorScreen
        error={failure}
        onRetry={() => (image ? void scan(image) : setFailure(null))}
        extraAction={{ label: 'Fill manually', onPress: () => router.back() }}
      />
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.content}>
        <Text style={styles.title}>Scan Receipt</Text>
        {scanning ? <ActivityIndicator testID="ocr-scanning" /> : null}
        {failure ? <Text style={styles.error}>{INLINE_MESSAGES[failure.code] ?? failure.message}</Text> : null}
        {draft ? (
          <View style={styles.preview}>
            <Image testID="ocr-image" source={{ uri: draft.raw_image_url }} style={styles.image} resizeMode="contain" />
            {FIELDS.filter(({ key }) => draft.extracted_data[key]).map(({ key, label }) => (
              <View key={key} style={styles.row}>
                <Text style={styles.label}>{label}</Text>
                <Text style={styles.value}>{draft.extracted_data[key]}</Text>
              </View>
            ))}
            <Pressable accessibilityRole="button" style={styles.primary} onPress={confirm}>
              <Text style={styles.primaryText}>Confirm draft</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => void discardLocal()}>
              <Text style={styles.secondaryText}>Fill manually</Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.preview}>
            <Pressable accessibilityRole="button" style={styles.primary} disabled={scanning} onPress={() => void pick('camera')}>
              <Text style={styles.primaryText}>Take photo</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.secondary} disabled={scanning} onPress={() => void pick('library')}>
              <Text style={styles.secondaryText}>Choose from library</Text>
            </Pressable>
            {failure ? (
              <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => router.back()}>
                <Text style={styles.secondaryText}>Fill manually</Text>
              </Pressable>
            ) : null}
          </View>
        )}
        <Pressable accessibilityRole="button" style={styles.secondary} onPress={() => void discardLocal()}>
          <Text style={styles.secondaryText}>Cancel</Text>
        </Pressable>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing.md, gap: theme.spacing.md },
  title: { fontSize: 22, fontWeight: '700', color: theme.colors.text },
  error: { color: theme.colors.danger, fontSize: 14 },
  preview: { gap: theme.spacing.md },
  image: { width: '100%', height: 200, backgroundColor: theme.colors.surface },
  row: { gap: theme.spacing.xs },
  label: { fontSize: 12, color: theme.colors.muted },
  value: { fontSize: 16, color: theme.colors.text },
  primary: { backgroundColor: theme.colors.primary, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  primaryText: { color: theme.colors.primaryText, fontSize: 16, fontWeight: '600' },
  secondary: { borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface, borderRadius: theme.radius, padding: theme.spacing.md, alignItems: 'center' },
  secondaryText: { color: theme.colors.text, fontSize: 16 },
});
