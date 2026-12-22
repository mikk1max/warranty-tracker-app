import React from 'react';
import { useLocalSearchParams } from 'expo-router';
import { ProductDetailsScreen } from '../../../screens/ProductDetailsScreen';

export default function ProductDetailsRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ProductDetailsScreen productId={id} />;
}
