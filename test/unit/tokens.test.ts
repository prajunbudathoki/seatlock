import { SignJWT, UnsecuredJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { createTokenService, InvalidTokenError } from '../../src/modules/auth/tokens.js';

const config = {
  JWT_SECRET: 'unit-test-secret-0123456789-0123456789',
  JWT_TTL_SECONDS: 3600,
  JWT_ISSUER: 'seatlock',
  JWT_AUDIENCE: 'seatlock-api',
};
const tokens = createTokenService(config);
const subject = { userId: '7d3c1d8e-2f1a-4b6c-9e0d-1a2b3c4d5e6f', role: 'organizer' as const };
const key = new TextEncoder().encode(config.JWT_SECRET);

/** Builds a token signed with our real key, overriding one aspect at a time. */
function forge(overrides: { iss?: string; aud?: string; exp?: number; role?: string } = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ role: overrides.role ?? 'organizer' })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(subject.userId)
    .setIssuer(overrides.iss ?? config.JWT_ISSUER)
    .setAudience(overrides.aud ?? config.JWT_AUDIENCE)
    .setIssuedAt(now - 7200)
    .setExpirationTime(overrides.exp ?? now + 3600)
    .sign(key);
}

describe('token service', () => {
  it('round-trips: a token it issues verifies to the same identity', async () => {
    const { accessToken, expiresIn } = await tokens.issue(subject);
    expect(expiresIn).toBe(3600);
    await expect(tokens.verify(accessToken)).resolves.toEqual(subject);
  });

  it('rejects an expired token', async () => {
    const expired = await forge({ exp: Math.floor(Date.now() / 1000) - 60 });
    await expect(tokens.verify(expired)).rejects.toThrow(InvalidTokenError);
  });

  it('rejects a token whose payload was edited (signature no longer matches)', async () => {
    const { accessToken } = await tokens.issue({ ...subject, role: 'customer' });
    const [header, , signature] = accessToken.split('.');
    const escalated = Buffer.from(
      JSON.stringify({ sub: subject.userId, role: 'admin', iss: 'seatlock', aud: 'seatlock-api' }),
    ).toString('base64url');
    await expect(tokens.verify(`${header}.${escalated}.${signature}`)).rejects.toThrow(
      InvalidTokenError,
    );
  });

  it('rejects an unsigned "alg: none" token', async () => {
    const unsigned = new UnsecuredJWT({ role: 'admin' })
      .setSubject(subject.userId)
      .setIssuer(config.JWT_ISSUER)
      .setAudience(config.JWT_AUDIENCE)
      .setExpirationTime('1h')
      .encode();
    await expect(tokens.verify(unsigned)).rejects.toThrow(InvalidTokenError);
  });

  it('rejects a token signed with a different secret', async () => {
    const other = createTokenService({
      ...config,
      JWT_SECRET: 'another-secret-0123456789-0123456789',
    });
    const { accessToken } = await other.issue(subject);
    await expect(tokens.verify(accessToken)).rejects.toThrow(InvalidTokenError);
  });

  it('rejects the wrong issuer or audience', async () => {
    await expect(tokens.verify(await forge({ iss: 'someone-else' }))).rejects.toThrow(
      InvalidTokenError,
    );
    await expect(tokens.verify(await forge({ aud: 'another-api' }))).rejects.toThrow(
      InvalidTokenError,
    );
  });

  it('rejects a correctly signed token with an unknown role', async () => {
    await expect(tokens.verify(await forge({ role: 'superuser' }))).rejects.toThrow(
      InvalidTokenError,
    );
  });

  it('rejects garbage', async () => {
    await expect(tokens.verify('not.a.jwt')).rejects.toThrow(InvalidTokenError);
  });
});
