import type { ProductDetails, ProductListItem } from '../api/types';

export function productListItemFixture(overrides: Partial<ProductListItem> = {}): ProductListItem {
  return {
    product_id: 1,
    brand: 'Acme',
    model: 'X-100',
    purchase_date: '2026-01-10',
    state: 'active',
    expiry_date: '2028-01-10',
    remaining_days: 600,
    nearest_expiry_date: '2028-01-10',
    days_remaining: 600,
    badge: 'active',
    ...overrides,
  };
}

export function productDetailsFixture(overrides: Partial<ProductDetails> = {}): ProductDetails {
  return {
    product_id: 1,
    brand: 'Acme',
    model: 'X-100',
    serial_number: 'SN-0001',
    store_name: 'Acme Store',
    purchase_date: '2026-01-10',
    created_at: '2026-01-11T10:00:00.000Z',
    receipt_url: null,
    warranties: [
      { type: 'statutory', period_months: 24, expiry_date: '2028-01-10', remaining_days: 600, state: 'active', terms: null },
    ],
    last_service_date: null,
    ...overrides,
  };
}
