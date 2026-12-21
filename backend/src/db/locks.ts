import { AppError } from '../errors.js';
import type { Db } from '../ports.js';

export async function lockProduct(tx: Db, userId: number, productId: number): Promise<void> {
  const { rows } = await tx.query(
    'SELECT product_id FROM products WHERE product_id = $1 AND user_id = $2 FOR UPDATE',
    [productId, userId],
  );
  if (rows.length === 0) throw new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
}
