import type { FastifyInstance } from 'fastify';
import { parseInput, unauthorized } from '../lib/errors.js';
import type { RegisterInput } from '../services/auth.service.js';
import type { RouteDeps } from './deps.js';
import { rateLimit } from './guards.js';
import { loginSchema, registerSchema } from './schemas.js';

export function registerAuthRoutes(app: FastifyInstance, { services, guards }: RouteDeps): void {
  const registerLimiter = rateLimit(services.limiter, {
    scope: 'auth-register',
    limit: 60,
    key: (request) => request.ip,
  });
  const loginLimiter = rateLimit(services.limiter, {
    scope: 'auth-login',
    limit: 120,
    key: (request) => request.ip,
  });

  app.post('/api/auth/register', { preHandler: [registerLimiter] }, async (request, reply) => {
    const body = parseInput(registerSchema, request.body);
    const profile = body.restaurant;

    const input: RegisterInput = {
      email: body.email,
      password: body.password,
      name: body.name,
      role: body.role,
      capacity: body.role === 'rider' ? (body.capacity ?? 2) : undefined,
      restaurant:
        body.role === 'restaurant'
          ? {
              name: profile?.name ?? body.name,
              lat: profile?.lat ?? 12.9716,
              lng: profile?.lng ?? 77.5946,
            }
          : undefined,
    };

    const result = await services.auth.register(input);
    return reply.code(201).send({
      token: result.token,
      token_type: 'Bearer',
      expires_in: services.config.jwtTtlSeconds,
      user: result.user,
    });
  });

  app.post('/api/auth/login', { preHandler: [loginLimiter] }, async (request) => {
    const body = parseInput(loginSchema, request.body);
    const result = await services.auth.login(body.email, body.password);
    return {
      token: result.token,
      token_type: 'Bearer',
      expires_in: services.config.jwtTtlSeconds,
      user: result.user,
    };
  });

  app.get('/api/auth/me', { preHandler: [guards.authenticate] }, async (request) => {
    const user = guards.user(request);
    const profile = services.auth.getUser(user.id);
    if (!profile) throw unauthorized('User no longer exists', 'INVALID_TOKEN');
    return { user: profile };
  });
}
