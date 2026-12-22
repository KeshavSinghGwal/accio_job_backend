import type { FastifyInstance } from 'fastify';
import { parseInput } from '../lib/errors.js';
import type { RouteDeps } from './deps.js';
import { rateLimit } from './guards.js';
import { evalActorsSchema } from './schemas.js';

export function registerEvalRoutes(app: FastifyInstance, { services }: RouteDeps): void {
  const evalLimiter = rateLimit(services.limiter, {
    scope: 'eval-actors',
    limit: 120,
    key: (request) => request.ip,
  });

  // POST /api/eval/actors ----------------------------------------------------
  app.post('/api/eval/actors', { preHandler: [evalLimiter] }, async (request, reply) => {
    const body = parseInput(evalActorsSchema, request.body);
    const actors = await services.eval.createActors(body);
    return reply.code(201).send(actors);
  });
}
