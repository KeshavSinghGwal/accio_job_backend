import type { AuthUser } from '../lib/auth-types.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Set by the auth guards once a bearer token has been verified. */
    auth?: AuthUser;
    /** Exact JSON bytes of the request body, kept for webhook HMAC checks. */
    rawBody?: string;
  }
}
