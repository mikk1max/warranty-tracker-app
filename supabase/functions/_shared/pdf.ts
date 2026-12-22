import PDFDocument from 'pdfkit';
import { remainingDays } from './dates.ts';

export interface PdfItem {
  brand: string;
  model: string;
  serial_number: string | null;
  store_name: string | null;
  purchase_date: string;
  warranties: { type: string; expiry_date: string }[];
  repairs: { repair_date: string; description?: string | null; cost: number | null; service_center?: string | null }[];
  receipt_link: string | null;
}

export function renderPdf(items: PdfItem[], font: Uint8Array, todayIso: string): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ margin: 40, autoFirstPage: false });
      const chunks: Uint8Array[] = [];
      doc.on('data', (c: Uint8Array) => chunks.push(c));
      doc.on('error', reject);
      doc.on('end', () => {
        const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
        let o = 0;
        for (const c of chunks) {
          out.set(c, o);
          o += c.length;
        }
        resolve(out);
      });
      doc.registerFont('body', font as unknown as Buffer);
      doc.addPage();
      doc.font('body');
      const state = (iso: string) => (remainingDays(iso, todayIso) >= 0 ? 'active' : 'expired');
      items.forEach((it, i) => {
        if (i > 0) doc.moveDown(1.5);
        doc.fontSize(14).text(`${it.brand} ${it.model}`);
        doc.fontSize(10);
        if (it.serial_number) doc.text(`Serial number: ${it.serial_number}`);
        if (it.store_name) doc.text(`Store: ${it.store_name}`);
        doc.text(`Purchase date: ${it.purchase_date}`);
        const com = it.warranties.find((w) => w.type === 'commercial');
        const sta = it.warranties.find((w) => w.type === 'statutory');
        doc.text(
          com ? `Commercial warranty: ${state(com.expiry_date)}, expires ${com.expiry_date}` : 'No commercial warranty',
        );
        if (sta) doc.text(`Statutory warranty: ${state(sta.expiry_date)}, expires ${sta.expiry_date}`);
        if (it.repairs.length === 0) doc.text('No repairs');
        else {
          doc.text('Repairs:');
          for (const r of it.repairs) {
            const cost = r.cost === null || r.cost === undefined ? '' : Number(r.cost).toFixed(2);
            doc.text(`${r.repair_date} | ${r.description ?? ''} | ${cost} | ${r.service_center ?? ''}`);
          }
        }
        if (it.receipt_link) doc.text(`Receipt: ${it.receipt_link}`);
      });
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}
