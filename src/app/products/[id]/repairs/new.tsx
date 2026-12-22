import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { AddRepairFormScreen } from '../../../../screens/AddRepairFormScreen';

export default function AddRepairRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <AddRepairFormScreen productId={Number(id)} />;
}
