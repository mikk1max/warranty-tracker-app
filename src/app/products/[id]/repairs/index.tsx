import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { RepairHistoryScreen } from '../../../../screens/RepairHistoryScreen';

export default function RepairHistoryRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <RepairHistoryScreen productId={Number(id)} />;
}
