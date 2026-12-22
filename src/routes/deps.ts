import type { AppServices } from '../context.js';
import type { createAuthGuards } from './guards.js';

export interface RouteDeps {
  services: AppServices;
  guards: ReturnType<typeof createAuthGuards>;
}
