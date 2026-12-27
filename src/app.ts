// Importing the augmentation keeps `request.auth` / `request.rawBody` typed even
// when the compiler builds the program from the entry file instead of the
// tsconfig `include` glob (as Vercel's build step does).
import './types/fastify-augment.js';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type Config } from './config.js';
import { createServices, startServices, stopServices, type AppServices } from './context.js';
import { openDatabase, type Db } from './db/database.js';
import { AppError, zodDetails } from './lib/errors.js';
import { newRequestId } from './lib/ids.js';
import { applyRateLimitHeaders, createAuthGuards } from './routes/guards.js';
import { registerAuthRoutes } from './routes/auth.routes.js';
import { registerEvalRoutes } from './routes/eval.routes.js';
import { registerRootRoutes } from './routes/health.routes.js';
import { registerOpsRoutes } from './routes/ops.routes.js';
import { registerOrderRoutes } from './routes/orders.routes.js';
import { registerPaymentRoutes } from './routes/payments.routes.js';
import { registerRiderRoutes } from './routes/riders.routes.js';
import { registerSupportRoutes } from './routes/support.routes.js';
import type { EngineLogger } from './services/dispatch.engine.js';
import { ZodError } from 'zod';

const here = dirname(fileURLToPath(import.meta.url));
const openApiPath = resolve(here, 'openapi.json');
const openApiDocument = JSON.parse(readFileSync(openApiPath, 'utf8')) as Record<string, unknown>;

const silentLogger: EngineLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

export interface BuiltApp {
  app: FastifyInstance;
  services: AppServices;
}

/**
 * Serverless filesystems can be read-only, so a database we cannot open must
 * not take the whole API down: fall back to an in-memory database instead.
 */
function openDbWithFallback(config: Config): Db {
  try {
    return openDatabase(config.databasePath);
  } catch (error) {
    console.error(`cannot open database at ${config.databasePath}, falling back to :memory::`, error);
    return openDatabase(':memory:');
  }
}

export async function buildApp(config: Config, existingDb?: Db): Promise<BuiltApp> {
  const db = existingDb ?? openDbWithFallback(config);

  const app = Fastify({
    logger:
      config.logLevel === 'silent'
        ? false
        : {
            level: config.logLevel,
            redact: ['req.headers.authorization', 'req.headers.x-signature'],
          },
    trustProxy: true,
    genReqId: () => newRequestId(),
    bodyLimit: 1024 * 1024,
  });

  try {
    const engineLogger: EngineLogger =
      config.logLevel === 'silent'
        ? silentLogger
        : {
            info: (obj, msg) => app.log.info(obj as object, msg),
            warn: (obj, msg) => app.log.warn(obj as object, msg),
            error: (obj, msg) => app.log.error(obj as object, msg),
          };

    const services = await createServices(config, db, engineLogger);
    const guards = createAuthGuards(services.auth);

    // We need the exact bytes for HMAC verification, so keep the raw JSON
    // string on the request before handing the parsed value to handlers.
    app.removeContentTypeParser('application/json');
    app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
      const raw = typeof body === 'string' ? body : body.toString('utf8');
      request.rawBody = raw;
      if (raw.trim() === '') {
        done(new AppError(400, 'INVALID_JSON', 'Request body is empty'));
        return;
      }
      try {
        done(null, JSON.parse(raw));
      } catch {
        done(new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON'));
      }
    });

    await app.register(cors, {
      origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',').map((origin) => origin.trim()),
      methods: ['GET', 'POST', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key', 'X-Signature'],
      exposedHeaders: ['Location', 'Idempotency-Replayed', 'X-Request-Id', 'RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After'],
      maxAge: 86400,
    });

    await app.register(swagger, {
      mode: 'static',
      specification: { path: openApiPath, baseDir: here },
    });
    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: true,
        tryItOutEnabled: true,
        persistAuthorization: true,
      },
    });

    app.addHook('onRequest', async (request, reply) => {
      reply.header('x-request-id', String(request.id));

      const path = request.url.split('?')[0];
      if (!path.startsWith('/api/') || request.method === 'OPTIONS') return;

      const result = services.limiter.consume(`global:${request.ip}`, config.rateLimitGlobalPerMin, 60);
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
    });

    app.setErrorHandler((error, request, reply) => {
      if (error instanceof AppError) {
        if (error.headers) {
          for (const [name, value] of Object.entries(error.headers)) reply.header(name, value);
        }
        return reply.code(error.statusCode).send({
          error: {
            code: error.code,
            message: error.message,
            ...(error.details !== undefined ? { details: error.details } : {}),
          },
          request_id: String(request.id),
        });
      }

      if (error instanceof ZodError) {
        return reply.code(422).send({
          error: { code: 'VALIDATION_ERROR', message: 'Request validation failed', details: zodDetails(error) },
          request_id: String(request.id),
        });
      }

      const fault = error as { statusCode?: unknown; message?: unknown };
      const statusCode = typeof fault.statusCode === 'number' ? fault.statusCode : 500;

      if (statusCode >= 400 && statusCode < 500) {
        return reply.code(statusCode).send({
          error: {
            code: statusCode === 413 ? 'PAYLOAD_TOO_LARGE' : 'BAD_REQUEST',
            message: typeof fault.message === 'string' ? fault.message : 'Bad request',
          },
          request_id: String(request.id),
        });
      }

      request.log.error({ err: error }, 'unhandled request error');
      return reply.code(500).send({
        error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side' },
        request_id: String(request.id),
      });
    });

    app.setNotFoundHandler((request, reply) => {
      return reply.code(404).send({
        error: { code: 'ROUTE_NOT_FOUND', message: `No route matches ${request.method} ${request.url.split('?')[0]}` },
        request_id: String(request.id),
      });
    });

    app.get('/openapi.json', async (_request, reply) => {
      reply.header('content-type', 'application/json; charset=utf-8');
      return openApiDocument;
    });

    registerRootRoutes(app, services);
    registerAuthRoutes(app, { services, guards });
    registerOrderRoutes(app, { services, guards });
    registerRiderRoutes(app, { services, guards });
    registerPaymentRoutes(app, { services, guards });
    registerSupportRoutes(app, { services, guards });
    registerOpsRoutes(app, { services, guards });
    registerEvalRoutes(app, { services, guards });

    app.addHook('onClose', async () => {
      await stopServices(services);
      try {
        db.close();
      } catch {
        // Already closed (for example when startup failed halfway).
      }
    });

    await app.ready();
    startServices(services);

    return { app, services };
  } catch (error) {
    try {
      await app.close();
    } catch {
      // Ignore secondary close errors while surfacing the original failure.
    }
    try {
      db.close();
    } catch {
      // Ignore.
    }
    throw error;
  }
}

let serverlessApp: Promise<BuiltApp> | undefined;

function getServerlessApp(): Promise<BuiltApp> {
  if (!serverlessApp) {
    // Drop the cached promise on failure so a bad cold start can be retried
    // instead of poisoning every later invocation.
    serverlessApp = buildApp(loadConfig()).catch((error) => {
      serverlessApp = undefined;
      throw error;
    });
  }
  return serverlessApp;
}

/**
 * Serverless entry point (re-exported by `api/index.ts` for Vercel).
 *
 * Vercel invokes a module's default export with Node's raw req/res, so we hand
 * the request straight to Fastify's HTTP handler instead of calling listen().
 */
export default async function serverlessHandler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  try {
    const { app } = await getServerlessApp();
    await app.ready();
    await new Promise<void>((resolve) => {
      res.once('close', () => resolve());
      app.server.emit('request', req, res);
    });
  } catch (error) {
    console.error('serverless handler failed:', error);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json; charset=utf-8');
    }
    res.end(
      JSON.stringify({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Server failed to start',
          // Temporary: makes a cold-start failure diagnosable from the response.
          details: error instanceof Error ? `${error.message}` : String(error),
        },
      }),
    );
  }
}
