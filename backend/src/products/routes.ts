import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { AppError, type FieldError } from '../errors.js';
import { readMultipart } from '../files/multipart.js';
import { validateImage } from '../files/image.js';
import type { Deps } from '../ports.js';
import { lockProduct } from '../db/locks.js';
import { addDays, addMonthsClamped, isRealDate } from '../warranty/dates.js';

const MAX_TEXT = 255;

const parseProductId = (raw: string): number => {
  const id = /^\d{1,10}$/.test(raw) ? Number(raw) : 0;
  if (id < 1 || id > 2147483647) throw new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
  return id;
};

const PATCHABLE = ['brand', 'model', 'serial_number', 'store_name', 'purchase_date'];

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
    const id = parseProductId((req.params as { id: string }).id);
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

  app.delete('/products/:id', async (req, reply) => {
    const id = parseProductId((req.params as { id: string }).id);
    let receiptUrl: string;
    try {
      receiptUrl = await deps.db.transaction(async (tx) => {
        const { rows } = await tx.query<{ receipt_image_url: string }>(
          'SELECT receipt_image_url FROM products WHERE product_id = $1 AND user_id = $2 FOR UPDATE',
          [id, req.userId],
        );
        if (rows.length === 0) throw new AppError('PRODUCT_NOT_FOUND', 404, 'Product not found');
        await tx.query('DELETE FROM products WHERE product_id = $1 AND user_id = $2', [id, req.userId]);
        return rows[0].receipt_image_url;
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('TRANSACTION_FAILED', 500, 'Could not delete the product');
    }

    try {
      await deps.storage.delete(receiptUrl);
    } catch (err) {
      try {
        await deps.db.query(
          'INSERT INTO error_logs (user_id, flow, error_code, message, context) VALUES ($1, $2, $3, $4, $5)',
          [
            req.userId,
            'FLOW_8',
            'RECEIPT_DELETE_FAILED',
            `Receipt file deletion failed: ${err instanceof Error ? err.message : String(err)}`,
            JSON.stringify({ product_id: id, request_id: req.id, receipt_image_url: receiptUrl }),
          ],
        );
      } catch {
        // logging must never mask the response
      }
    }
    return reply.code(204).send();
  });

  app.patch('/products/:id', async (req) => {
    const id = parseProductId((req.params as { id: string }).id);
    const body = req.body;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new AppError('VALIDATION_ERROR', 400, 'Invalid request body', [
        { field: 'body', message: 'Body must be a JSON object' },
      ]);
    }
    const input = body as Record<string, unknown>;
    const errors: FieldError[] = [];
    const updates: Record<string, string | null> = {};

    for (const key of Object.keys(input)) {
      if (!PATCHABLE.includes(key)) errors.push({ field: key, message: `${key} cannot be edited` });
    }

    for (const name of ['brand', 'model', 'serial_number', 'store_name']) {
      if (!(name in input)) continue;
      const optionalField = name === 'serial_number' || name === 'store_name';
      const v = input[name];
      if (v === null && optionalField) {
        updates[name] = null;
      } else if (typeof v !== 'string') {
        errors.push({ field: name, message: `${name} must be a string` });
      } else {
        const t = v.trim();
        if (t.length > MAX_TEXT) errors.push({ field: name, message: `${name} must be at most ${MAX_TEXT} characters` });
        else if (!t && !optionalField) errors.push({ field: name, message: `${name} is required` });
        else updates[name] = t || null;
      }
    }

    if ('purchase_date' in input) {
      const v = input.purchase_date;
      const today = deps.clock.today();
      if (
        typeof v !== 'string' ||
        !isRealDate(v) ||
        v < addMonthsClamped(today, -240) ||
        v > addDays(today, 1)
      ) {
        errors.push({ field: 'purchase_date', message: 'purchase_date must be a valid date within the allowed range' });
      } else {
        updates.purchase_date = v;
      }
    }

    if (errors.length > 0) throw new AppError('VALIDATION_ERROR', 400, 'Validation failed', errors);

    type Row = Record<string, unknown> & { receipt_image_url: string };
    let product: Row;
    try {
      product = await deps.db.transaction(async (tx) => {
        await lockProduct(tx, req.userId, id);
        const keys = Object.keys(updates);
        if (keys.length > 0) {
          const sets = keys.map((k, i) => `${k} = $${i + 3}`).join(', ');
          await tx.query(`UPDATE products SET ${sets} WHERE product_id = $1 AND user_id = $2`, [
            id,
            req.userId,
            ...keys.map((k) => updates[k]),
          ]);
        }
        const { rows } = await tx.query<Row>(
          `SELECT ${PRODUCT_COLUMNS}, receipt_image_url FROM products WHERE product_id = $1 AND user_id = $2`,
          [id, req.userId],
        );
        return rows[0];
      });
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('TRANSACTION_FAILED', 500, 'Could not update the product');
    }

    const { receipt_image_url, ...rest } = product;
    const receipt_url = await deps.storage.signedUrl(receipt_image_url, 900);
    return { product: { ...rest, receipt_url }, warranties: [] };
  });
}
