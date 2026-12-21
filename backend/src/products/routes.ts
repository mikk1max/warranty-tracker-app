import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AppError, type FieldError } from '../errors.js';
import { readMultipart } from '../files/multipart.js';
import { validateImage } from '../files/image.js';
import type { Deps } from '../ports.js';
import { addDays, addMonthsClamped, isRealDate } from '../warranty/dates.js';

const MAX_TEXT = 255;

const PRODUCT_COLUMNS = 'product_id, brand, model, serial_number, store_name, purchase_date, created_at';

export function registerProductRoutes(app: FastifyInstance, deps: Deps): void {
  app.get('/products', async (req) => {
    const { rows } = await deps.db.query(
      'SELECT product_id, brand, model, purchase_date FROM products WHERE user_id = $1 ORDER BY product_id',
      [req.userId],
    );
    return rows;
  });

  app.get('/products/:id', async (req) => {
    const raw = (req.params as { id: string }).id;
    const id = /^\d{1,10}$/.test(raw) ? Number(raw) : 0;
    if (id < 1 || id > 2147483647) throw new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
    const { rows } = await deps.db.query<{ receipt_image_url: string }>(
      `SELECT ${PRODUCT_COLUMNS}, receipt_image_url FROM products WHERE product_id = $1 AND user_id = $2`,
      [id, req.userId],
    );
    if (rows.length === 0) throw new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
    const { receipt_image_url, ...product } = rows[0];
    const receipt_url = await deps.storage.signedUrl(receipt_image_url, 900);
    return { ...product, receipt_url };
  });

  app.post('/products', async (req, reply) => {
    const { fields: raw, files } = await readMultipart(req);
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) if (v !== '') fields[k] = v;

    const errors: FieldError[] = [];
    const required = (name: string): string => {
      const v = fields[name]?.trim() ?? '';
      if (!v) errors.push({ field: name, message: `${name} is required` });
      else if (v.length > MAX_TEXT) errors.push({ field: name, message: `${name} must be at most ${MAX_TEXT} characters` });
      return v;
    };
    const optional = (name: string): string | null => {
      const v = fields[name]?.trim() ?? '';
      if (v.length > MAX_TEXT) errors.push({ field: name, message: `${name} must be at most ${MAX_TEXT} characters` });
      return v || null;
    };

    const brand = required('brand');
    const model = required('model');
    const serialNumber = optional('serial_number');
    const storeName = optional('store_name');

    const purchaseDate = fields.purchase_date ?? '';
    if (!purchaseDate) {
      errors.push({ field: 'purchase_date', message: 'purchase_date is required' });
    } else {
      const today = deps.clock.today();
      if (
        !isRealDate(purchaseDate) ||
        purchaseDate < addMonthsClamped(today, -240) ||
        purchaseDate > addDays(today, 1)
      ) {
        errors.push({ field: 'purchase_date', message: 'purchase_date must be a valid date within the allowed range' });
      }
    }

    const file = files.receipt;
    const image = file ? validateImage(file.data) : null;
    if (fields.draft_id !== undefined && file) {
      errors.push({ field: 'receipt', message: 'receipt cannot be combined with draft_id' });
    } else if (!file) {
      errors.push({ field: 'receipt', message: 'receipt is required' });
    } else if (!image) {
      errors.push({ field: 'receipt', message: 'receipt must be a JPEG, PNG or HEIC image up to 10 MB' });
    }

    if (errors.length > 0 || !file || !image) {
      throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', errors);
    }

    let receiptUrl: string;
    try {
      receiptUrl = await deps.storage.put(`receipts/${randomUUID()}.${image.ext}`, file.data, image.contentType);
    } catch {
      throw new AppError('UPLOAD_FAILED', 502, 'Receipt upload failed');
    }

    try {
      const productId = await deps.db.transaction(async (tx) => {
        const { rows } = await tx.query<{ product_id: number }>(
          `INSERT INTO products (user_id, brand, model, serial_number, store_name, purchase_date, receipt_image_url)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING product_id`,
          [req.userId, brand, model, serialNumber, storeName, purchaseDate, receiptUrl],
        );
        return rows[0].product_id;
      });
      return reply.code(201).send({ product_id: productId });
    } catch {
      try {
        await deps.storage.delete(receiptUrl);
      } catch {
        // best-effort cleanup
      }
      throw new AppError('TRANSACTION_FAILED', 500, 'Could not save the product');
    }
  });
}
