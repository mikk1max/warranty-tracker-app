export type Clock = { now(): Date; today(): string };
export type Sleep = (ms: number) => Promise<void>;

export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}

export interface Storage {
  put(key: string, data: Buffer, contentType: string): Promise<string>;
  get(url: string): Promise<{ data: Buffer; contentType: string } | null>;
  delete(url: string): Promise<void>;
  signedUrl(url: string, ttlSeconds: number): Promise<string>;
  list(prefix: string): Promise<string[]>;
}

export interface OcrService {
  recognize(image: Buffer, contentType: string): Promise<string>;
}

export type PushMessage = { token: string; title: string; body: string; data: { product_id: number } };
export type PushResult = { token: string; status: 'ok' | 'invalid_token' | 'error'; error?: string };
export interface PushService {
  send(messages: PushMessage[]): Promise<PushResult[]>;
}

export interface AuthVerifier {
  verify(token: string): Promise<{ authId: string; email: string }>;
}

export interface Deps {
  db: Db;
  clock: Clock;
  sleep: Sleep;
  storage: Storage;
  ocr: OcrService;
  push: PushService;
  auth: AuthVerifier;
}
