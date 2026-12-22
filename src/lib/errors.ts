import type { ZodError, ZodType } from 'zod';

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;
  readonly headers?: Record<string, string>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    options: { details?: unknown; headers?: Record<string, string>; cause?: unknown } = {},
  ) {
    super(message, { cause: options.cause });
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = options.details;
    this.headers = options.headers;
  }
}

export function notFound(code: string, message: string): AppError {
  return new AppError(404, code, message);
}

export function forbidden(message = 'You do not have access to this resource'): AppError {
  return new AppError(403, 'FORBIDDEN', message);
}

export function unauthorized(message = 'Authentication required', code = 'UNAUTHORIZED'): AppError {
  return new AppError(401, code, message);
}

export function conflict(code: string, message: string, details?: unknown): AppError {
  return new AppError(409, code, message, { details });
}

export function validationError(message: string, details?: unknown): AppError {
  return new AppError(422, 'VALIDATION_ERROR', message, { details });
}

export function zodDetails(error: ZodError): Array<{ path: string; message: string; code: string }> {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
    code: issue.code,
  }));
}

export function parseInput<T>(schema: ZodType<T>, input: unknown, message = 'Request validation failed'): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw validationError(message, zodDetails(result.error));
  }
  return result.data;
}
