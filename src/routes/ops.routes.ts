import type { FastifyInstance } from 'fastify';
import { parseInput } from '../lib/errors.js';
import type { RouteDeps } from './deps.js';
import { rateLimit } from './guards.js';
import { delayReportQuerySchema } from './schemas.js';

export function registerOpsRoutes(app: FastifyInstance, { services, guards }: RouteDeps): void {
  const opsLimiter = rateLimit(services.limiter, {
    scope: 'ops',
    limit: 240,
    key: (request) => request.auth?.id ?? request.ip,
  });

  // GET /api/ops/delays ------------------------------------------------------
  app.get(
    '/api/ops/delays',
    { preHandler: [...guards.requireRoles('admin'), opsLimiter] },
    async (request) => {
      const query = parseInput(delayReportQuerySchema, request.query, 'Query parameters are invalid');
      return services.ops.delayReport({
        limit: query.limit,
        includeTerminal: query.include_terminal,
      });
    },
  );

  // GET /api/ops/surge -------------------------------------------------------
  app.get(
    '/api/ops/surge',
    { preHandler: [...guards.requireRoles('admin'), opsLimiter] },
    async () => services.ops.surgeReport(),
  );
}
