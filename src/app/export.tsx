import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { ExportScreen } from '../screens/ExportScreen';

export default function ExportRoute() {
  const { ids } = useLocalSearchParams<{ ids?: string }>();
  const productIds = (ids ?? '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  return <ExportScreen productIds={productIds} />;
}
