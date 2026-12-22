export type ApiErrorField = { field: string; message: string };

export class ApiError extends Error {
  code: string;
  fields?: ApiErrorField[];
  constructor(code: string, message: string, fields?: ApiErrorField[]) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.fields = fields;
  }
}

export type FileInput = { uri: string; name: string; type: string };

export type WarrantyState = 'active' | 'expiring_soon' | 'expired';

export type Warranty = {
  type: 'commercial' | 'statutory';
  period_months: number;
  expiry_date: string;
  remaining_days: number;
  state: WarrantyState;
  terms: string | null;
};

export type ProductListItem = {
  product_id: number;
  brand: string;
  model: string;
  purchase_date: string;
  state: WarrantyState;
  expiry_date: string;
  remaining_days: number;
  nearest_expiry_date: string;
  days_remaining: number;
  badge: WarrantyState;
};

export type ProductDetails = {
  product_id: number;
  brand: string;
  model: string;
  serial_number: string | null;
  store_name: string | null;
  purchase_date: string;
  created_at: string;
  receipt_url: string | null;
  warranties: Warranty[];
  last_service_date: string | null;
};

export type Repair = {
  repair_id: number;
  repair_date: string;
  description: string | null;
  cost: number | null;
  service_center: string | null;
  created_at: string;
};

export type OcrDraft = {
  draft_id: number;
  raw_image_url: string;
  extracted_data: { brand?: string; model?: string; purchase_date?: string; store_name?: string };
};

export type ListProductsParams = {
  state?: 'all' | 'active' | 'expiring_soon' | 'expired';
  q?: string;
  sort?: 'nearest_expiry' | 'purchase_date' | 'brand';
};

export interface ApiClient {
  listProducts(params?: ListProductsParams): Promise<ProductListItem[]>;
  getProduct(id: number): Promise<ProductDetails>;
  createProduct(input: {
    brand: string;
    model: string;
    serial_number?: string;
    store_name?: string;
    purchase_date: string;
    commercial_period_months?: number;
    commercial_terms?: string;
    receipt?: FileInput;
    draft_id?: number;
  }): Promise<{ product_id: number }>;
  updateProduct(
    id: number,
    patch: {
      brand?: string;
      model?: string;
      serial_number?: string | null;
      store_name?: string | null;
      purchase_date?: string;
      commercial_period_months?: number | null;
      commercial_terms?: string | null;
    },
  ): Promise<{ product: ProductDetails; warranties: unknown[] }>;
  deleteProduct(id: number): Promise<void>;
  listRepairs(productId: number): Promise<Repair[]>;
  createRepair(
    productId: number,
    input: { repair_date: string; description?: string; cost?: number; service_center?: string },
  ): Promise<{ repair_id: number }>;
  registerDevice(input: { push_token: string; platform: 'ios' | 'android' }): Promise<void>;
  createOcrDraft(image: FileInput): Promise<OcrDraft>;
  discardOcrDraft(draftId: number): Promise<void>;
  createExport(input: { product_ids: number[]; format: 'pdf' | 'csv' }): Promise<{ download_url: string; expires_at: string }>;
}
