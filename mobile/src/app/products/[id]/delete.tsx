import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { DeleteConfirmationScreen } from '../../../screens/DeleteConfirmationScreen';

export default function DeleteProductRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <DeleteConfirmationScreen productId={Number(id)} />;
}
