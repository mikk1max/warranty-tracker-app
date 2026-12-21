import type { PushMessage, PushResult, PushService } from '../ports.js';

export class ConsolePush implements PushService {
  async send(messages: PushMessage[]): Promise<PushResult[]> {
    return messages.map((m) => {
      console.log(`[push] ${m.token}: ${m.title} - ${m.body} (product ${m.data.product_id})`);
      return { token: m.token, status: 'ok' as const };
    });
  }
}
