export type FieldError = { field: string; message: string };

export class AppError extends Error {
  constructor(
    public readonly code: string,
    public readonly httpStatus: number,
    message: string,
    public readonly fields?: FieldError[],
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export function flowForRoute(method: string, url: string): string {
  const path = url.split('?')[0].replace(/\/+$/, '') || '/';
  if (/^\/ocr-drafts(\/|$)/.test(path)) return 'FLOW_2';
  if (/^\/devices(\/|$)/.test(path)) return 'FLOW_4';
  if (/^\/products\/[^/]+\/repairs(\/|$)/.test(path)) return 'FLOW_5';
  if (path === '/exports' && method === 'POST') return 'FLOW_6';
  if (path === '/products') {
    if (method === 'POST') return 'FLOW_1';
    if (method === 'GET') return 'FLOW_3';
  }
  if (/^\/products\/[^/]+$/.test(path)) {
    if (method === 'GET') return 'FLOW_3';
    if (method === 'PATCH') return 'FLOW_7';
    if (method === 'DELETE') return 'FLOW_8';
  }
  return 'SYSTEM';
}
