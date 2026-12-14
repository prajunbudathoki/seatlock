import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env.js';

const valid = { DATABASE_URL: 'postgres://user:pass@localhost:5432/app' };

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

  it('rejects a non-Postgres DATABASE_URL', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://localhost/app' })).toThrow(/DATABASE_URL/);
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
