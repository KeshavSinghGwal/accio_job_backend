import type { FastifyInstance } from 'fastify';
import type { AppServices } from '../context.js';

export function registerRootRoutes(app: FastifyInstance, services: AppServices): void {
  app.get('/', async () => ({
    name: 'tomato-live',
    description: 'Order dispatch and live tracking backend',
    docs: '/docs',
    openapi: '/openapi.json',
    health: '/health',
  }));

  app.get('/health', async () => {
    const queue = services.dispatch.queueStats();
    return {
      status: 'ok',
      service: 'tomato-live',
      now: new Date().toISOString(),
      uptime_seconds: Math.round(process.uptime()),
      queue: { pending: queue.pending, processing: queue.processing, failed: queue.failed },
      riders: services.locations.stats(),
    };
  });
}
