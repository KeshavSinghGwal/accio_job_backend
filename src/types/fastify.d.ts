import 'fastify';
import type { AuthUser } from '../lib/auth-types.js';

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthUser;
    rawBody?: string;
  }
}
