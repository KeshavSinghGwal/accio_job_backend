import type { FastifyInstance } from 'fastify';
import { parseInput } from '../lib/errors.js';
import type { RouteDeps } from './deps.js';
import { rateLimit } from './guards.js';
import { supportAskSchema } from './schemas.js';

export function registerSupportRoutes(app: FastifyInstance, { services, guards }: RouteDeps): void {
  const askLimiter = rateLimit(services.limiter, {
    scope: 'support-ask',
    limit: 120,
    key: (request) => request.auth?.id ?? request.ip,
  });

  // POST /api/support/ask ----------------------------------------------------
  app.post(
    '/api/support/ask',
    { preHandler: [...guards.requireRoles('customer', 'restaurant', 'rider', 'admin'), askLimiter] },
    async (request) => {
      const user = guards.user(request);
      const body = parseInput(supportAskSchema, request.body);
      return services.support.ask(user, body);
    },
  );
}
