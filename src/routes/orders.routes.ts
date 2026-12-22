import type { FastifyInstance } from 'fastify';
import { AppError, parseInput } from '../lib/errors.js';
import type { RouteDeps } from './deps.js';
import { rateLimit } from './guards.js';
import { listOrdersQuerySchema, updateOrderStatusSchema } from './schemas.js';

function readIdempotencyKey(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header[0] : header;
  const key = raw?.trim();
  if (!key) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required for order creation');
  }
  if (key.length > 200) {
    throw new AppError(400, 'INVALID_IDEMPOTENCY_KEY', 'Idempotency-Key must be 200 characters or fewer');
  }
  return key;
}

function writeSse(reply: import('fastify').FastifyReply, chunk: string): void {
  if (!reply.raw.writableEnded && !reply.raw.destroyed) {
    reply.raw.write(chunk);
  }
}

export function registerOrderRoutes(app: FastifyInstance, { services, guards }: RouteDeps): void {
  const orderCreateLimiter = rateLimit(services.limiter, {
    scope: 'orders-create',
    limit: 2_000,
    key: (request) => request.auth?.id ?? request.ip,
  });
  const orderReadLimiter = rateLimit(services.limiter, {
    scope: 'orders-read',
    limit: 3_000,
    key: (request) => request.auth?.id ?? request.ip,
  });
  const orderWriteLimiter = rateLimit(services.limiter, {
    scope: 'orders-write',
    limit: 1_200,
    key: (request) => request.auth?.id ?? request.ip,
  });

  // POST /api/orders ---------------------------------------------------------
  app.post(
    '/api/orders',
    { preHandler: [...guards.requireRoles('customer'), orderCreateLimiter] },
    async (request, reply) => {
      const user = guards.user(request);
      const idempotencyKey = readIdempotencyKey(request.headers['idempotency-key']);
      const result = services.orders.createOrder(user, idempotencyKey, request.body);

      reply.header('location', `/api/orders/${result.order.id}`);
      reply.header('idempotency-replayed', result.replayed ? 'true' : 'false');
      return reply.code(201).send(result.order);
    },
  );

  // GET /api/orders ----------------------------------------------------------
  app.get(
    '/api/orders',
    { preHandler: [...guards.requireRoles('customer', 'restaurant', 'rider', 'admin'), orderReadLimiter] },
    async (request) => {
      const user = guards.user(request);
      const query = parseInput(listOrdersQuerySchema, request.query, 'Query parameters are invalid');
      return { orders: services.orders.listOrders(user, query) };
    },
  );

  // GET /api/orders/:id ------------------------------------------------------
  app.get(
    '/api/orders/:id',
    { preHandler: [...guards.requireRoles('customer', 'restaurant', 'rider', 'admin'), orderReadLimiter] },
    async (request) => {
      const user = guards.user(request);
      const { id } = request.params as { id: string };
      return services.orders.getOrder(user, id);
    },
  );

  // POST /api/orders/:id/status ---------------------------------------------
  app.post(
    '/api/orders/:id/status',
    { preHandler: [...guards.requireRoles('customer', 'restaurant', 'rider', 'admin'), orderWriteLimiter] },
    async (request) => {
      const user = guards.user(request);
      const { id } = request.params as { id: string };
      const body = parseInput(updateOrderStatusSchema, request.body);
      const reason = body.reason ?? body.cancellation_reason;
      return services.orders.updateStatus(user, id, body.status, reason);
    },
  );

  // GET /api/orders/:id/timeline --------------------------------------------
  app.get(
    '/api/orders/:id/timeline',
    { preHandler: [...guards.requireRoles('customer', 'restaurant', 'rider', 'admin'), orderReadLimiter] },
    async (request) => {
      const user = guards.user(request);
      const { id } = request.params as { id: string };
      return { order_id: id, events: services.orders.getTimeline(user, id) };
    },
  );

  // GET /api/orders/:id/track (SSE) -----------------------------------------
  app.get(
    '/api/orders/:id/track',
    { preHandler: [guards.authenticateSse] },
    async (request, reply) => {
      const user = guards.user(request);
      const { id } = request.params as { id: string };

      // Authorise and 404/403 before switching protocols.
      services.orders.getOrder(user, id);
      const snapshot = services.tracking.snapshot(id)!;

      reply.hijack();
      const raw = reply.raw;
      const corsOrigin = services.config.corsOrigin === '*' ? '*' : services.config.corsOrigin.split(',')[0].trim();

      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': corsOrigin,
        'X-Request-Id': String(request.id),
      });
      raw.flushHeaders?.();
      raw.write('retry: 3000\n\n');

      const send = (event: Record<string, unknown>) => {
        writeSse(reply, `data: ${JSON.stringify(event)}\n\n`);
        if (event.type === 'stream.close') raw.end();
      };

      send({
        type: 'snapshot',
        order_id: id,
        status: snapshot.status,
        at: new Date().toISOString(),
        order: snapshot,
        eta_seconds: snapshot.eta_seconds,
        eta_at: snapshot.eta_at,
      });

      // Terminal orders get the snapshot and a clean close, which keeps simple
      // curl/fetch tests from hanging forever.
      if (snapshot.status === 'DELIVERED' || snapshot.status === 'CANCELLED') {
        raw.end();
        return;
      }

      const unsubscribe = services.broker.subscribe(id, send);
      const heartbeat = setInterval(() => {
        writeSse(reply, `: heartbeat ${Date.now()}\n\n`);
      }, 15_000);
      heartbeat.unref?.();

      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
      };

      request.raw.on('close', cleanup);
      request.raw.on('error', cleanup);
      raw.on('error', cleanup);
    },
  );
}
