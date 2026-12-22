import { describe, expect, it } from 'vitest';
import { parseReceiptText } from '../../functions/_shared/parse.ts';

const TODAY = '2026-06-15';

function lines(...ls: string[]): string {
  return ls.join('\n');
}

describe('parseReceiptText: full receipt', () => {
  it('extracts store, date, brand and model', () => {
    const text = lines(
      'MEDIA EXPERT Sp. z o.o.',
      'ul. Prosta 1, Warszawa',
      'Data: 12.05.2026',
      'Samsung Galaxy S24 3999,00',
      'Kabel USB 29,99',
      'SUMA PLN 4028,99',
    );
    const r = parseReceiptText(text, TODAY);
    expect(r.unreadable).toBe(false);
    expect(r.fields).toMatchObject({
      store_name: 'MEDIA EXPERT Sp. z o.o.',
      purchase_date: '2026-05-12',
      brand: 'Samsung',
      model: 'Galaxy S24',
    });
  });
});

describe('parseReceiptText: purchase_date formats', () => {
  const cases: Array<[string, string]> = [
    ['12.05.2026', '2026-05-12'],
    ['12-05-2026', '2026-05-12'],
    ['12/05/2026', '2026-05-12'],
    ['2026-05-12', '2026-05-12'],
    ['01.02.2026', '2026-02-01'],
  ];
  it.each(cases)('parses %s', (raw, iso) => {
    const text = lines('SKLEP ELEKTRO', `Data sprzedazy ${raw}`, 'Philips Hue Bulb 89.99');
    const r = parseReceiptText(text, TODAY);
    expect(r.fields).toMatchObject({ purchase_date: iso });
  });

  it('takes the first matching date', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 10.05.2026', 'Termin 20.05.2026', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(text, TODAY).fields).toMatchObject({ purchase_date: '2026-05-10' });
  });

  it('accepts today', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 15.06.2026', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(text, TODAY).fields).toMatchObject({ purchase_date: '2026-06-15' });
  });

  it('accepts today + 1 day', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 16.06.2026', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(text, TODAY).fields).toMatchObject({ purchase_date: '2026-06-16' });
  });

  it('skips a date later than today + 1 and uses the next valid one', () => {
    const text = lines('SKLEP ELEKTRO', 'Gwarancja do 17.06.2026', 'Data 2026-06-01', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(text, TODAY).fields).toMatchObject({ purchase_date: '2026-06-01' });
  });

  it('omits purchase_date when only future dates exist', () => {
    const text = lines('SKLEP ELEKTRO', 'Gwarancja do 17.06.2026', 'Bosch Drill X1 299,00');
    const r = parseReceiptText(text, TODAY);
    expect(r.fields).not.toHaveProperty('purchase_date');
    expect(r.unreadable).toBe(false);
  });

  it('today + 1 crosses month and year end', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 01.01.2027', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(text, '2026-12-31').fields).toMatchObject({ purchase_date: '2027-01-01' });
    const text2 = lines('SKLEP ELEKTRO', 'Data 02.01.2027', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(text2, '2026-12-31').fields).not.toHaveProperty('purchase_date');
  });

  it('accepts leap day and skips a non-existent date', () => {
    const leap = lines('SKLEP ELEKTRO', 'Data 29.02.2024', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(leap, TODAY).fields).toMatchObject({ purchase_date: '2024-02-29' });
    const bad = lines('SKLEP ELEKTRO', 'Data 29.02.2025', 'Data 03.03.2025', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(bad, TODAY).fields).toMatchObject({ purchase_date: '2025-03-03' });
  });
});

describe('parseReceiptText: store_name', () => {
  it('uses the first non-empty line, trimmed', () => {
    const text = lines('', '   ', '  RTV EURO AGD  ', 'Data 12.05.2026', 'Sony WH1000 XM5 1299,00');
    expect(parseReceiptText(text, TODAY).fields).toMatchObject({ store_name: 'RTV EURO AGD' });
  });

  it('truncates to 255 characters', () => {
    const long = 'S'.repeat(300);
    const text = lines(long, 'Data 12.05.2026', 'Sony WH1000 XM5 1299,00');
    const r = parseReceiptText(text, TODAY);
    expect(r.fields.store_name).toBe('S'.repeat(255));
  });
});

describe('parseReceiptText: product line', () => {
  it('picks the line with the highest amount, comma or dot', () => {
    const text = lines(
      'SKLEP ELEKTRO',
      'Data 12.05.2026',
      'Logitech MX Master 3S 449.99',
      'Apple iPhone 15 Pro 5199,00',
      'Etui Silikon 79,90',
    );
    expect(parseReceiptText(text, TODAY).fields).toMatchObject({ brand: 'Apple', model: 'iPhone 15 Pro' });
  });

  it('compares amounts numerically across separators', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 12.05.2026', 'Dell Monitor U2723 1000.50', 'Asus Router AX 999,99');
    expect(parseReceiptText(text, TODAY).fields).toMatchObject({ brand: 'Dell', model: 'Monitor U2723' });
  });

  it('ignores total lines', () => {
    const totals = ['SUMA', 'RAZEM', 'DO ZAPŁATY', 'TOTAL', 'PTU'];
    for (const word of totals) {
      const text = lines('SKLEP ELEKTRO', 'Data 12.05.2026', 'Lenovo ThinkPad T14 4500,00', `${word} 9999,99`);
      expect(parseReceiptText(text, TODAY).fields).toMatchObject({ brand: 'Lenovo', model: 'ThinkPad T14' });
    }
  });

  it('removes all amounts from the line and uses the largest amount of a line', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 12.05.2026', 'Dyson V15 Detect 1 x 2999,00 2999,00', 'Xiaomi Band 8 2000,00');
    const r = parseReceiptText(text, TODAY);
    expect(r.fields.brand).toBe('Dyson');
    expect(r.fields.model).toMatch(/^V15 Detect/);
    expect(r.fields.model).not.toContain('2999');
  });

  it('does not treat date parts as amounts', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 28.12.2026 godz 10:15', 'Canon EOS R50 59,99');
    const r = parseReceiptText(text, '2026-12-28');
    expect(r.fields).toMatchObject({ purchase_date: '2026-12-28', brand: 'Canon', model: 'EOS R50' });
  });

  it('omits brand and model when no product line exists', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 12.05.2026', 'Dziekujemy za zakupy', 'SUMA 100,00');
    const r = parseReceiptText(text, TODAY);
    expect(r.unreadable).toBe(false);
    expect(r.fields).toMatchObject({ purchase_date: '2026-05-12', store_name: 'SKLEP ELEKTRO' });
    expect(r.fields).not.toHaveProperty('brand');
    expect(r.fields).not.toHaveProperty('model');
  });

  it('is readable with a product line and no date', () => {
    const text = lines('SKLEP ELEKTRO', 'Paragon fiskalny', 'Garmin Forerunner 265 1799,00');
    const r = parseReceiptText(text, TODAY);
    expect(r.unreadable).toBe(false);
    expect(r.fields).toMatchObject({ brand: 'Garmin', model: 'Forerunner 265' });
    expect(r.fields).not.toHaveProperty('purchase_date');
  });
});

describe('parseReceiptText: unreadable', () => {
  it('text shorter than 20 characters', () => {
    expect(parseReceiptText('Data 12.05.2026', TODAY).unreadable).toBe(true);
    expect(parseReceiptText('', TODAY).unreadable).toBe(true);
  });

  it('no purchase_date and no product line', () => {
    const text = lines('SKLEP ELEKTRO', 'Dziekujemy za zakupy', 'Zapraszamy ponownie', 'SUMA 100,00');
    expect(parseReceiptText(text, TODAY).unreadable).toBe(true);
  });

  it('only future dates and no product line', () => {
    const text = lines('SKLEP ELEKTRO', 'Dziekujemy za zakupy', 'Data 20.06.2026');
    expect(parseReceiptText(text, TODAY).unreadable).toBe(true);
  });

  it('is deterministic', () => {
    const text = lines('SKLEP ELEKTRO', 'Data 12.05.2026', 'Bosch Drill X1 299,00');
    expect(parseReceiptText(text, TODAY)).toEqual(parseReceiptText(text, TODAY));
  });
});
