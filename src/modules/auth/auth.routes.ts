import { Router } from 'express';
import { AppError } from '../../http/errors.js';
import { authenticate, requireAuth } from '../../http/middleware/authenticate.js';
import type { RateLimits } from '../../http/middleware/rate-limit.js';
import type { UsersRepository } from '../users/users.repository.js';
import { loginBody, registerBody } from './auth.schemas.js';
import type { AuthService } from './auth.service.js';
import type { TokenService } from './tokens.js';

/**
 * Routes are thin: validate input (Zod errors become 400s in the error handler), call the
 * service, shape the response. Business rules live in the service.
 */
export function authRouter(deps: {
  auth: AuthService;
  tokens: TokenService;
  users: UsersRepository;
  limits: RateLimits;
}): Router {
  const router = Router();

  router.post('/auth/register', ...deps.limits.register, async (req, res) => {
    const user = await deps.auth.register(registerBody.parse(req.body));
    res.status(201).json({ user });
  });

  router.post('/auth/login', ...deps.limits.login, async (req, res) => {
    const { accessToken, expiresIn } = await deps.auth.login(loginBody.parse(req.body));
    res.json({ accessToken, tokenType: 'Bearer', expiresIn });
  });

  router.get('/me', authenticate(deps.tokens), async (req, res) => {
    const { userId } = requireAuth(req);
    // Read from the database rather than trusting the token alone: the account may have been
    // deleted since the token was issued.
    const user = await deps.users.findById(userId);
    if (!user) {
      throw new AppError(401, 'Unauthorized', {
        detail: 'Account no longer exists',
        headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' },
      });
    }
    res.json({ user });
  });

  return router;
}
