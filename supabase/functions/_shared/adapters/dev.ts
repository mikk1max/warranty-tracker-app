import type { OcrService, PushMessage, PushResult, PushService } from '../ports.ts';

export const DEV_RECEIPT_TEXT = ['ACME Electronics', 'Samsung Galaxy S24', 'Date: 2026-06-10', 'TOTAL 899.99'].join('\n');

export class DevOcr implements OcrService {
  async recognize(_image: Uint8Array, _contentType: string): Promise<string> {
    return DEV_RECEIPT_TEXT;
  }
}

export class ConsolePush implements PushService {
  async send(messages: PushMessage[]): Promise<PushResult[]> {
    return messages.map((m) => {
      console.log(`[push] ${m.token}: ${m.title} - ${m.body}`);
      return { token: m.token, status: 'ok' as const };
    });
  }
}
