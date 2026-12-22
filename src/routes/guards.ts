import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { AppError, unauthorized } from '../lib/errors.js';
import type { AuthUser, Role } from '../lib/auth-types.js';
import type { RateLimitResult, TokenBucketLimiter } from '../lib/rate-limit.js';
import type { AuthService } from '../services/auth.service.js';

export type Guard = (request: FastifyRequest, reply: FastifyReply) => Promise<void> | void;

export function createAuthGuards(auth: AuthService): {
  authenticate: Guard;
  authenticateSse: Guard;
  requireRoles: (...roles: Role[]) => Guard[];
  user: (request: FastifyRequest) => AuthUser;
} {
  const fromHeader = (request: FastifyRequest): string | null => {
    const header = request.headers.authorization;
    if (!header) return null;
    const [scheme, token] = header.split(' ');
    if (!token || scheme.toLowerCase() !== 'bearer') return null;
    return token.trim() || null;
  };

  const authenticate: Guard = async (request) => {
    const token = fromHeader(request);
    if (!token) throw unauthorized('Missing Authorization: Bearer <token> header');
    request.auth = await auth.verifyToken(token);
  };

  const authenticateSse: Guard = async (request) => {
    // EventSource cannot set headers in a browser, so the SSE route also takes ?token=.
    const queryToken = (request.query as { token?: unknown } | undefined)?.token;
    const token = fromHeader(request) ?? (typeof queryToken === 'string' && queryToken ? queryToken : null);
    if (!token) throw unauthorized('Provide a bearer token or ?token= for the event stream');
    request.auth = await auth.verifyToken(token);
  };

  const requireRoles = (...roles: Role[]): Guard[] => [
    authenticate,
    async (request) => {
      if (!request.auth || !roles.includes(request.auth.role)) {
        throw new AppError(403, 'FORBIDDEN', `This endpoint is only available to: ${roles.join(', ')}`);
      }
    },
  ];

  const user = (request: FastifyRequest): AuthUser => {
    if (!request.auth) throw unauthorized();
    return request.auth;
  };

  return { authenticate, authenticateSse, requireRoles, user };
}

export function rateLimit(
  limiter: TokenBucketLimiter,
  options: {
    scope: string;
    limit: number;
    windowSeconds?: number;
    key: (request: FastifyRequest) => string;
  },
): Guard {
  return async (request, reply) => {
    const result = limiter.consume(
      `${options.scope}:${options.key(request)}`,
      options.limit,
      options.windowSeconds ?? 60,
    );
    applyRateLimitHeaders(reply, result);

    if (!result.allowed) {
      throw new AppError(429, 'RATE_LIMITED', 'Too many requests. Slow down and retry shortly.', {
        details: { retry_after_seconds: result.retryAfterSeconds },
        headers: {
          'retry-after': String(result.retryAfterSeconds),
          'ratelimit-limit': String(result.limit),
          'ratelimit-remaining': '0',
          'ratelimit-reset': String(result.resetSeconds),
        },
      });
    }
  };
}

export function applyRateLimitHeaders(reply: FastifyReply, result: RateLimitResult): void {
  reply.header('ratelimit-limit', String(result.limit));
  reply.header('ratelimit-remaining', String(result.remaining));
  reply.header('ratelimit-reset', String(result.resetSeconds));
}

// Keeps Fastify's preHandler typing happy when guards are passed inline.
export type RouteGuard = preHandlerHookHandler;
