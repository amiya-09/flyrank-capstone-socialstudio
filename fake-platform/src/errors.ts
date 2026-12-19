import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';

/** An error we expect and can describe to the caller. */
export class AppError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Extra response headers, e.g. Retry-After on a 429. */
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export interface ErrorBody {
  error: { code: string; message: string };
}

export function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } };
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json(errorBody('not_found', 'Route not found'));
};

/** One place that turns any thrown error into the standard error body. */
export function createErrorHandler(logger: Logger): ErrorRequestHandler {
  return (err, _req, res, _next) => {
    if (err instanceof AppError) {
      res.set(err.headers);
      res.status(err.status).json(errorBody(err.code, err.message));
      return;
    }
    // Errors raised by express.json() / express.urlencoded().
    const type = (err as { type?: string } | undefined)?.type;
    if (type === 'entity.parse.failed') {
      res.status(400).json(errorBody('invalid_request', 'Request body is not valid JSON'));
      return;
    }
    if (type === 'entity.too.large') {
      res.status(413).json(errorBody('payload_too_large', 'Request body is too large'));
      return;
    }
    // Unexpected: log the message and stack only, never the request.
    const e = err instanceof Error ? err : new Error(String(err));
    logger.error({ err: { message: e.message, stack: e.stack } }, 'unhandled error');
    res.status(500).json(errorBody('internal_error', 'Internal server error'));
  };
}
