import type { FastifyInstance } from 'fastify';
import { forbidden, parseInput } from '../lib/errors.js';
import type { RouteDeps } from './deps.js';
import { rateLimit } from './guards.js';
import { riderLocationSchema } from './schemas.js';

export function registerRiderRoutes(app: FastifyInstance, { services, guards }: RouteDeps): void {
  const locationLimiter = rateLimit(services.limiter, {
    scope: 'rider-location',
    limit: 240, // one ping every 5s is 12/min; the rest is burst headroom
    key: (request) => request.auth?.id ?? request.ip,
  });
  const offerLimiter = rateLimit(services.limiter, {
    scope: 'rider-offers',
    limit: 1_200,
    key: (request) => request.auth?.id ?? request.ip,
  });
  const acceptLimiter = rateLimit(services.limiter, {
    scope: 'rider-accept',
    limit: 300,
    key: (request) => request.auth?.id ?? request.ip,
  });

  // POST /api/riders/:id/location -------------------------------------------
  app.post(
    '/api/riders/:id/location',
    { preHandler: [...guards.requireRoles('rider'), locationLimiter] },
    async (request) => {
      const user = guards.user(request);
      const { id } = request.params as { id: string };
      const body = parseInput(riderLocationSchema, request.body);

      let heading: number | null = null;
      if (body.heading !== undefined && body.heading !== null) {
        heading = ((body.heading % 360) + 360) % 360;
      }

      const result = services.riders.updateLocation(user, id, {
        lat: body.lat,
        lng: body.lng,
        heading,
        accuracy_m: body.accuracy_m ?? null,
      });
      return { accepted: true, ...result };
    },
  );

  // GET /api/riders/:id/offers ----------------------------------------------
  app.get(
    '/api/riders/:id/offers',
    { preHandler: [...guards.requireRoles('rider', 'admin'), offerLimiter] },
    async (request) => {
      const user = guards.user(request);
      const { id } = request.params as { id: string };
      return services.riders.getOffers(user, id);
    },
  );

  // POST /api/riders/:id/offers/:offerId/accept -----------------------------
  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    { preHandler: [...guards.requireRoles('rider'), acceptLimiter] },
    async (request) => {
      const user = guards.user(request);
      const { id, offerId } = request.params as { id: string; offerId: string };
      if (user.id !== id) throw forbidden('You cannot accept an offer on behalf of another rider');
      return services.dispatch.acceptOffer(user.id, offerId);
    },
  );

  // GET /api/riders/:id/route ------------------------------------------------
  app.get(
    '/api/riders/:id/route',
    { preHandler: [...guards.requireRoles('rider', 'admin'), offerLimiter] },
    async (request) => {
      const user = guards.user(request);
      const { id } = request.params as { id: string };
      return services.riders.getRoute(user, id);
    },
  );
}
