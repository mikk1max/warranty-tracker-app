import { describe, expect, it } from 'vitest';
import { toCsv } from '../../functions/_shared/csv.ts';

const HEADER =
  'brand,model,serial_number,store_name,purchase_date,statutory_expiry,commercial_expiry,last_service_date,repairs_count,repairs_total_cost,receipt_link';

type Row = Parameters<typeof toCsv>[0][number];

function row(overrides: Record<string, unknown> = {}): Row {
  return {
    brand: 'Bosch',
    model: 'WAN28',
    serial_number: 'SN123',
    store_name: 'MediaMarkt',
    purchase_date: '2026-01-31',
    statutory_expiry: '2028-01-31',
    commercial_expiry: '2029-01-31',
    last_service_date: '2026-06-15',
    repairs_count: 2,
    repairs_total_cost: 150.5,
    receipt_link: 'https://files.test/receipts/u1/r.jpg?token=abc',
    ...overrides,
  } as unknown as Row;
}

function lines(csv: string): string[] {
  return csv.replace(/\n$/, '').split('\n');
}

describe('toCsv', () => {
  it('writes the English header with columns in specs/07 order', () => {
    const out = toCsv([row()]);
    expect(lines(out)[0]).toBe(HEADER);
  });

  it('writes header only for an empty row list', () => {
    const out = toCsv([]);
    expect(lines(out)).toEqual([HEADER]);
  });

  it('writes one line per row in the given order with plain values', () => {
    const out = toCsv([
      row(),
      row({ brand: 'Samsung', model: 'QE55', serial_number: 'X9', repairs_count: 0, repairs_total_cost: 0 }),
    ]);
    const ls = lines(out);
    expect(ls).toHaveLength(3);
    expect(ls[1]).toBe(
      'Bosch,WAN28,SN123,MediaMarkt,2026-01-31,2028-01-31,2029-01-31,2026-06-15,2,150.50,https://files.test/receipts/u1/r.jpg?token=abc',
    );
    expect(ls[2].startsWith('Samsung,QE55,X9,')).toBe(true);
  });

  it('formats repairs_total_cost with two decimals', () => {
    const cost = (v: number) => lines(toCsv([row({ repairs_total_cost: v })]))[1].split(',')[9];
    expect(cost(0)).toBe('0.00');
    expect(cost(150.5)).toBe('150.50');
    expect(cost(99.99)).toBe('99.99');
    expect(cost(1200)).toBe('1200.00');
  });

  it('writes null values as empty cells', () => {
    const out = toCsv([
      row({ commercial_expiry: null, last_service_date: null, serial_number: null, store_name: null }),
    ]);
    const cells = lines(out)[1].split(',');
    expect(cells).toHaveLength(11);
    expect(cells[2]).toBe('');
    expect(cells[3]).toBe('');
    expect(cells[6]).toBe('');
    expect(cells[7]).toBe('');
    expect(cells[4]).toBe('2026-01-31');
  });

  it('uses \\n line endings, no \\r and no BOM', () => {
    const out = toCsv([row(), row()]);
    expect(out).not.toContain('\r');
    expect(out.charCodeAt(0)).not.toBe(0xfeff);
    expect(out.startsWith('brand,')).toBe(true);
  });

  it('keeps UTF-8 characters intact', () => {
    const out = toCsv([row({ brand: 'Żółć', store_name: 'Sklep Łódź' })]);
    const ls = lines(out);
    expect(ls[1].startsWith('Żółć,WAN28,SN123,Sklep Łódź,')).toBe(true);
    const bytes = Buffer.from(out, 'utf8');
    expect(bytes[0]).toBe('b'.charCodeAt(0));
    expect(bytes.toString('utf8')).toBe(out);
  });

  it('quotes fields with a comma (RFC 4180)', () => {
    const out = toCsv([row({ store_name: 'Shop, Warsaw' })]);
    expect(lines(out)[1]).toContain(',"Shop, Warsaw",2026-01-31,');
  });

  it('quotes fields with a double quote and doubles it', () => {
    const out = toCsv([row({ model: 'TV 55" OLED' })]);
    expect(lines(out)[1]).toContain('Bosch,"TV 55"" OLED",SN123,');
  });

  it('quotes fields with a newline', () => {
    const out = toCsv([row({ model: 'line1\nline2' })]);
    expect(out).toContain('Bosch,"line1\nline2",SN123,');
  });

  it.each([
    ['=SUM(A1:A2)', "'=SUM(A1:A2)"],
    ['+48123', "'+48123"],
    ['-5', "'-5"],
    ['@cmd', "'@cmd"],
  ])('prefixes text cell %s with an apostrophe', (value, expected) => {
    for (const field of ['brand', 'model', 'serial_number', 'store_name'] as const) {
      const cells = lines(toCsv([row({ [field]: value })]))[1].split(',');
      const idx = ['brand', 'model', 'serial_number', 'store_name'].indexOf(field);
      expect(cells[idx]).toBe(expected);
    }
  });

  it('does not prefix when the dangerous character is not first', () => {
    const cells = lines(toCsv([row({ brand: 'A=B', model: 'X-1', serial_number: 'a@b', store_name: 'C+D' })]))[1].split(',');
    expect(cells.slice(0, 4)).toEqual(['A=B', 'X-1', 'a@b', 'C+D']);
  });

  it('applies the apostrophe before quoting', () => {
    const out = toCsv([row({ brand: '=HYPERLINK("http://x","y")', store_name: '-1,5' })]);
    const l = lines(out)[1];
    expect(l.startsWith('"\'=HYPERLINK(""http://x"",""y"")",WAN28,SN123,"\'-1,5",2026-01-31,')).toBe(true);
  });

  it('does not prefix non-text columns', () => {
    const link = '-https://files.test/x';
    const out = toCsv([row({ receipt_link: link, repairs_count: 0, repairs_total_cost: 0 })]);
    const cells = lines(out)[1].split(',');
    expect(cells[8]).toBe('0');
    expect(cells[9]).toBe('0.00');
    expect(cells[10]).toBe(link);
  });

  it('writes empty strings as empty cells', () => {
    const cells = lines(toCsv([row({ serial_number: '' })]))[1].split(',');
    expect(cells[2]).toBe('');
  });
});
