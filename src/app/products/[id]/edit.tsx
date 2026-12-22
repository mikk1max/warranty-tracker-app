import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { ProductFormScreen } from '../../../screens/ProductFormScreen';

export default function EditProductRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ProductFormScreen mode="edit" productId={Number(id)} />;
}
