import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env.js';

const valid = {
  DATABASE_URL: 'postgres://user:pass@localhost:5432/app',
  JWT_SECRET: 'unit-test-secret-0123456789-0123456789',
  PAYMENT_WEBHOOK_SECRET: 'unit-test-webhook-secret-0123456789-0123',
};

describe('loadConfig', () => {
  it('applies defaults for optional settings', () => {
    const config = loadConfig(valid);
    expect(config).toMatchObject({ NODE_ENV: 'development', PORT: 3000, DB_POOL_MAX: 10 });
  });

  it('coerces numeric strings from the environment', () => {
    expect(loadConfig({ ...valid, PORT: '8080' }).PORT).toBe(8080);
  });

  it('rejects a missing DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });

  it('rejects a JWT secret shorter than 32 characters', () => {
    expect(() => loadConfig({ ...valid, JWT_SECRET: 'too-short' })).toThrow(/JWT_SECRET/);
  });

  it('rejects a missing or short webhook secret', () => {
    expect(() => loadConfig({ ...valid, PAYMENT_WEBHOOK_SECRET: undefined })).toThrow(
      /PAYMENT_WEBHOOK_SECRET/,
    );
    expect(() => loadConfig({ ...valid, PAYMENT_WEBHOOK_SECRET: 'short' })).toThrow(
      /PAYMENT_WEBHOOK_SECRET/,
    );
  });

  it('rejects a non-Postgres DATABASE_URL', () => {
    expect(() => loadConfig({ ...valid, DATABASE_URL: 'mysql://localhost/app' })).toThrow(
      /DATABASE_URL/,
    );
  });

  it('reports every invalid field at once, without echoing values', () => {
    let message = '';
    try {
      loadConfig({ DATABASE_URL: 'nope-secret', PORT: '99999' });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('PORT');
    expect(message).not.toContain('nope-secret');
  });
});
