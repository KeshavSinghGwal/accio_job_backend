import type { FastifyInstance } from 'fastify';
import { AppError } from '../lib/errors.js';
import type { RouteDeps } from './deps.js';
import { rateLimit } from './guards.js';

export function registerPaymentRoutes(app: FastifyInstance, { services }: RouteDeps): void {
  const webhookLimiter = rateLimit(services.limiter, {
    scope: 'payments-webhook',
    limit: 6_000,
    key: (request) => request.ip,
  });

  // POST /api/payments/webhook ----------------------------------------------
  app.post('/api/payments/webhook', { preHandler: [webhookLimiter] }, async (request, reply) => {
    const rawBody = request.rawBody;
    if (typeof rawBody !== 'string') {
      throw new AppError(400, 'INVALID_JSON', 'Webhook body must be sent as application/json');
    }

    const header = request.headers['x-signature'];
    const signature = Array.isArray(header) ? header.join(',') : header;
    const result = services.payments.handleWebhook(rawBody, signature);
    return reply.code(result.statusCode).send(result.body);
  });
}
