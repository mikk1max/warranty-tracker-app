export type Clock = { now(): Date; today(): string };
export interface OcrService {
  recognize(image: Uint8Array, contentType: string): Promise<string>;
}
export type PushMessage = { token: string; title: string; body: string; data: { product_id: number } };
export type PushResult = { token: string; status: 'ok' | 'invalid_token' | 'error'; error?: string };
export interface PushService {
  send(messages: PushMessage[]): Promise<PushResult[]>;
}
export interface FileStore {
  download(bucket: string, path: string): Promise<{ data: Uint8Array; contentType: string } | null>;
  upload(bucket: string, path: string, data: Uint8Array, contentType: string): Promise<void>;
  remove(bucket: string, paths: string[]): Promise<void>;
  list(bucket: string, prefix: string): Promise<{ path: string; createdAt: string }[]>;
  signedUrl(bucket: string, path: string, ttlSeconds: number): Promise<string>;
}
export interface Rpc {
  call<T = any>(name: string, args?: Record<string, unknown>): Promise<T>;
}
export type Deps = {
  rpc: Rpc;
  files: FileStore;
  ocr: OcrService;
  push: PushService;
  clock: Clock;
  userId: string | null;
  cronSecret?: string;
  pdfFont?: Uint8Array;
};
