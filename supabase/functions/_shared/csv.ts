export interface CsvRow {
  brand: string;
  model: string;
  serial_number: string | null;
  store_name: string | null;
  purchase_date: string;
  statutory_expiry: string | null;
  commercial_expiry: string | null;
  last_service_date: string | null;
  repairs_count: number;
  repairs_total_cost: number;
  receipt_link: string | null;
}

const COLUMNS = [
  'brand',
  'model',
  'serial_number',
  'store_name',
  'purchase_date',
  'statutory_expiry',
  'commercial_expiry',
  'last_service_date',
  'repairs_count',
  'repairs_total_cost',
  'receipt_link',
] as const;

const TEXT_COLUMNS = new Set<string>(['brand', 'model', 'serial_number', 'store_name']);

function quote(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function cell(column: (typeof COLUMNS)[number], value: unknown): string {
  if (value === null || value === undefined) return '';
  if (column === 'repairs_total_cost') return quote(Number(value).toFixed(2));
  let text = String(value);
  if (TEXT_COLUMNS.has(column) && /^[=+\-@]/.test(text)) text = `'${text}`;
  return quote(text);
}

export function toCsv(rows: CsvRow[]): string {
  const lines = [COLUMNS.join(',')];
  for (const row of rows) {
    lines.push(COLUMNS.map((c) => cell(c, row[c])).join(','));
  }
  return lines.join('\n') + '\n';
}
