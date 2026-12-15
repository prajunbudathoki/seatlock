import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, PROBLEM_CONTENT_TYPE, type ProblemDetails } from '../errors.js';

/** Errors thrown by Express's body parser carry an HTTP status and an `expose` flag. */
interface HttpLikeError {
  status: number;
  expose?: boolean;
  type?: string;
}

function isHttpLikeError(err: unknown): err is HttpLikeError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'status' in err &&
    typeof err.status === 'number' &&
    err.status >= 400 &&
    err.status < 500
  );
}

function toProblem(err: unknown): ProblemDetails {
  if (err instanceof AppError) return err.toProblem();

  if (err instanceof ZodError) {
    return {
      type: '/problems/validation-error',
      title: 'Request validation failed',
      status: 400,
      errors: err.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    };
  }

  if (isHttpLikeError(err)) {
    if (err.type === 'entity.parse.failed') {
      return { type: '/problems/malformed-json', title: 'Malformed JSON body', status: 400 };
    }
    return { type: 'about:blank', title: 'Bad request', status: err.status };
  }

  // Unknown error = a bug. Never leak its message or stack to the client.
  return { type: 'about:blank', title: 'Internal Server Error', status: 500 };
}

/** Express recognises error handlers by their four parameters. Must be registered last. */
export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  // If the response already started streaming, Express's default handler must close the socket.
  if (res.headersSent) {
    next(err);
    return;
  }

  const problem = toProblem(err);
  if (problem.status >= 500) {
    // Full error (with stack) goes to the logs, tagged with the request ID.
    req.log.error({ err }, 'unhandled error');
  }

  if (err instanceof AppError) res.set(err.headers);

  res
    .status(problem.status)
    .type(PROBLEM_CONTENT_TYPE)
    .json({ ...problem, requestId: req.id });
};

/** Runs when no route matched. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(
    new AppError(404, 'Not Found', {
      detail: `No route for ${req.method} ${req.path}`,
    }),
  );
};
