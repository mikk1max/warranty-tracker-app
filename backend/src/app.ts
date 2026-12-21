import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { MULTIPART_FILE_LIMIT } from './files/multipart.js';
import type { Deps } from './ports.js';
import { AppError, flowForRoute } from './errors.js';
import { registerProductRoutes } from './products/routes.js';

declare module 'fastify' {
  interface FastifyRequest {
    userId: number;
  }
}

const isPublic = (url: string): boolean => {
  const path = url.split('?')[0];
  return path === '/health' || path.startsWith('/files/');
};

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorateRequest('userId', 0);
  app.register(multipart, { limits: { fileSize: MULTIPART_FILE_LIMIT } });

  app.addHook('onRequest', async (req, reply) => {
    if (isPublic(req.url)) return;
    const header = req.headers.authorization;
    const m = typeof header === 'string' ? /^Bearer (.+)$/.exec(header) : null;
    let identity: { authId: string; email: string } | undefined;
    if (m) {
      try {
        identity = await deps.auth.verify(m[1]);
      } catch {
        identity = undefined;
      }
    }
    if (!identity) {
      return reply.code(401).send({ code: 'UNAUTHENTICATED', message: 'Authentication required' });
    }
    await deps.db.query(
      'INSERT INTO users (auth_id, email) VALUES ($1, $2) ON CONFLICT (auth_id) DO NOTHING',
      [identity.authId, identity.email],
    );
    const { rows } = await deps.db.query<{ user_id: number }>(
      'SELECT user_id FROM users WHERE auth_id = $1',
      [identity.authId],
    );
    req.userId = rows[0].user_id;
  });

  app.setNotFoundHandler((_req, reply) =>
    reply.code(404).send({ code: 'ROUTE_NOT_FOUND', message: 'Route not found' }),
  );

  app.setErrorHandler(async (err, req, reply) => {
    let appErr: AppError;
    const errCode = (err as { code?: unknown }).code;
    if (err instanceof AppError) {
      appErr = err;
    } else if (
      typeof errCode === 'string' &&
      errCode.startsWith('FST_ERR_CTP') &&
      (err as { statusCode?: number }).statusCode === 400
    ) {
      appErr = new AppError('VALIDATION_ERROR', 400, 'Invalid request body', [
        { field: 'body', message: 'Body must be valid JSON' },
      ]);
    } else {
      appErr = new AppError('INTERNAL_ERROR', 500, 'Internal server error');
    }
    if (appErr.code !== 'UNAUTHENTICATED' && !(appErr.code === 'FORBIDDEN' && req.url.startsWith('/files/'))) {
      const params = (req.params ?? {}) as Record<string, unknown>;
      const context = { ...params, request_id: req.id, method: req.method, url: req.url };
      const original = err instanceof Error && !(err instanceof AppError) ? err.message : undefined;
      try {
        await deps.db.query(
          'INSERT INTO error_logs (user_id, flow, error_code, message, context) VALUES ($1, $2, $3, $4, $5)',
          [
            req.userId || null,
            flowForRoute(req.method, req.url),
            appErr.code,
            original ? `${appErr.message}: ${original}` : appErr.message,
            JSON.stringify(context),
          ],
        );
      } catch {
        // logging must never mask the response
      }
    }
    const body: { code: string; message: string; fields?: unknown } = {
      code: appErr.code,
      message: appErr.message,
    };
    if (appErr.fields) body.fields = appErr.fields;
    return reply.code(appErr.httpStatus).send(body);
  });

  app.get('/health', async () => ({ status: 'ok' }));
  registerProductRoutes(app, deps);

  return app;
}
