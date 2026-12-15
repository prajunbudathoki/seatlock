import { errors as joseErrors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import type { Config } from '../../config/env.js';
import { userRole, type UserRole } from '../../db/schema/index.js';

/** Who is making the request, as proven by a valid access token. */
export interface AuthContext {
  userId: string;
  role: UserRole;
}

export interface IssuedToken {
  accessToken: string;
  expiresIn: number;
}

export interface TokenService {
  issue(subject: AuthContext): Promise<IssuedToken>;
  /** Returns the caller's identity, or throws InvalidTokenError. */
  verify(token: string): Promise<AuthContext>;
}

export class InvalidTokenError extends Error {
  override name = 'InvalidTokenError';
}

const ALGORITHM = 'HS256';

const claimsSchema = z.object({
  sub: z.uuid(),
  role: z.enum(userRole.enumValues),
});

type TokenConfig = Pick<Config, 'JWT_SECRET' | 'JWT_TTL_SECONDS' | 'JWT_ISSUER' | 'JWT_AUDIENCE'>;

/**
 * Signed, short-lived access tokens (ADR-007).
 *
 * A JWT is three base64url parts: header.payload.signature. Anyone can READ the payload; the
 * signature (HMAC-SHA256 with our secret) only proves WE issued it and nobody changed it.
 * So: never put secrets in the payload.
 */
export function createTokenService(config: TokenConfig): TokenService {
  const key = new TextEncoder().encode(config.JWT_SECRET);

  return {
    async issue({ userId, role }) {
      const accessToken = await new SignJWT({ role })
        .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
        .setSubject(userId)
        .setIssuer(config.JWT_ISSUER)
        .setAudience(config.JWT_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(`${config.JWT_TTL_SECONDS}s`)
        .sign(key);
      return { accessToken, expiresIn: config.JWT_TTL_SECONDS };
    },

    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, {
          // Pinning the algorithm blocks the classic attack where a forged token declares
          // "alg": "none" (no signature) or a different algorithm than the one we sign with.
          algorithms: [ALGORITHM],
          issuer: config.JWT_ISSUER,
          audience: config.JWT_AUDIENCE,
        });
        const claims = claimsSchema.parse(payload);
        return { userId: claims.sub, role: claims.role };
      } catch (err) {
        if (err instanceof joseErrors.JOSEError || err instanceof z.ZodError) {
          throw new InvalidTokenError('invalid access token', { cause: err });
        }
        throw err;
      }
    },
  };
}
