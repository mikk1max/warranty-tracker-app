import Fastify, { type FastifyInstance } from 'fastify';
import type { Deps } from './ports.js';

declare module 'fastify' {
  interface FastifyRequest {
    userId: number;
  }
}

const isPublic = (url: string): boolean => {
  const path = url.split('?')[0];
  return path === '/health';
};

export function buildApp(deps: Deps): FastifyInstance {
  const app = Fastify({ logger: false });
  app.decorateRequest('userId', 0);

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

  app.get('/health', async () => ({ status: 'ok' }));

  return app;
}
