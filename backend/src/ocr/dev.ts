import type { OcrService } from '../ports.js';

const SAMPLE = [
  'TECHMART ELECTRONICS',
  'Receipt',
  'Date: 2026-03-14',
  'Samsung Galaxy S24',
  'Model: SM-S921B',
  'Total: 799.00 USD',
].join('\n');

export class DevOcr implements OcrService {
  async recognize(_image: Buffer, _contentType: string): Promise<string> {
    return SAMPLE;
  }
}
