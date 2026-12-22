export interface ParsedReceipt {
  fields: {
    store_name?: string;
    purchase_date?: string;
    brand?: string;
    model?: string;
  };
  unreadable: boolean;
}

const DATE_RE = /(?<!\d)(?:(\d{2})[.\-/](\d{2})[.\-/](\d{4})|(\d{4})-(\d{2})-(\d{2}))(?!\d)/g;
const AMOUNT_RE = /(?<!\d)\d+[.,]\d{2}(?!\d)/g;
const TOTAL_RE = /SUMA|RAZEM|DO\s+ZAPŁATY|TOTAL|PTU/i;
const DAY_MS = 86_400_000;

function validDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function findDate(text: string, todayIso: string): string | undefined {
  const [ty, tm, td] = todayIso.slice(0, 10).split('-').map(Number);
  const limit = Date.UTC(ty, tm - 1, td) + DAY_MS;
  for (const m of text.matchAll(DATE_RE)) {
    const [y, mo, d] = m[1] ? [+m[3], +m[2], +m[1]] : [+m[4], +m[5], +m[6]];
    if (!validDate(y, mo, d)) continue;
    if (Date.UTC(y, mo - 1, d) > limit) continue;
    return `${String(y).padStart(4, '0')}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  }
  return undefined;
}

function findProduct(lines: string[]): { brand: string; model: string } | undefined {
  let best: { amount: number; rest: string } | undefined;
  for (const line of lines) {
    if (TOTAL_RE.test(line)) continue;
    const noDates = line.replace(DATE_RE, ' ');
    const amounts = [...noDates.matchAll(AMOUNT_RE)].map((m) => Number(m[0].replace(',', '.')));
    if (amounts.length === 0) continue;
    const rest = noDates.replace(AMOUNT_RE, ' ').replace(/\s+/g, ' ').trim();
    if (!rest) continue;
    const amount = Math.max(...amounts);
    if (!best || amount > best.amount) best = { amount, rest };
  }
  if (!best) return undefined;
  const [brand, ...model] = best.rest.split(' ');
  return { brand, model: model.join(' ') };
}

export function parseReceiptText(text: string, todayIso: string): ParsedReceipt {
  const fields: ParsedReceipt['fields'] = {};
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const store = lines.find((l) => l.length > 0);
  if (store) fields.store_name = store.slice(0, 255);
  const date = findDate(text, todayIso);
  if (date) fields.purchase_date = date;
  const product = findProduct(lines);
  if (product) {
    fields.brand = product.brand;
    if (product.model) fields.model = product.model;
  }
  const unreadable = text.length < 20 || (!date && !product);
  return { fields, unreadable };
}
