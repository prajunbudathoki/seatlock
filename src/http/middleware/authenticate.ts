import type { Request, RequestHandler } from 'express';
import type { UserRole } from '../../db/schema/index.js';
import {
  InvalidTokenError,
  type AuthContext,
  type TokenService,
} from '../../modules/auth/tokens.js';
import { AppError } from '../errors.js';

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by `authenticate` once the bearer token has been verified. */
    auth?: AuthContext;
  }
}

function unauthorized(detail: string, invalidToken: boolean, cause?: unknown): AppError {
  return new AppError(401, 'Unauthorized', {
    detail,
    // RFC 6750: a 401 for bearer-token auth tells the client which scheme to use, and whether
    // the token it sent was the problem.
    headers: {
      'WWW-Authenticate': invalidToken ? 'Bearer error="invalid_token"' : 'Bearer',
    },
    cause,
  });
}

/** Requires a valid `Authorization: Bearer <token>` header and sets `req.auth`. */
export function authenticate(tokens: TokenService): RequestHandler {
  return verifyBearer(tokens, { required: true });
}

/**
 * For public endpoints whose answer depends on who is asking (an organizer sees their own drafts).
 * No header: continue anonymously. A header that is present but invalid is still a 401: silently
 * ignoring a bad token would hide client bugs.
 */
export function optionalAuthenticate(tokens: TokenService): RequestHandler {
  return verifyBearer(tokens, { required: false });
}

function verifyBearer(tokens: TokenService, { required }: { required: boolean }): RequestHandler {
  return async (req, _res, next) => {
    const header = req.headers.authorization;
    if (!header) {
      if (required) throw unauthorized('Missing bearer token', false);
      next();
      return;
    }

    const [scheme, token, ...rest] = header.split(' ');
    if (scheme?.toLowerCase() !== 'bearer' || !token || rest.length > 0) {
      throw unauthorized('Authorization header must be "Bearer <token>"', true);
    }

    try {
      req.auth = await tokens.verify(token);
    } catch (err) {
      if (err instanceof InvalidTokenError) {
        throw unauthorized('Invalid or expired token', true, err);
      }
      throw err;
    }
    next();
  };
}

/**
 * Must run after `authenticate`. 403 means "we know who you are, and you may not do this",
 * unlike 401, which means "we don't know who you are".
 */
export function requireRole(...roles: UserRole[]): RequestHandler {
  return (req, _res, next) => {
    const auth = requireAuth(req);
    if (!roles.includes(auth.role)) {
      throw new AppError(403, 'Forbidden', { detail: 'Your role cannot perform this action' });
    }
    next();
  };
}

/** For handlers behind `authenticate`: the caller's identity, guaranteed present. */
export function requireAuth(req: Request): AuthContext {
  if (!req.auth) {
    // Reaching this means a route forgot `authenticate`: a programming error, so a 500.
    throw new Error('requireAuth() called on a route without authenticate()');
  }
  return req.auth;
}
