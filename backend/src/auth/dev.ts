import type { AuthVerifier } from '../ports.js';

export class DevAuth implements AuthVerifier {
  async verify(token: string): Promise<{ authId: string; email: string }> {
    const m = /^dev:(.+)$/.exec(token);
    if (!m) throw new Error('invalid dev token');
    return { authId: token, email: m[1] };
  }
}
