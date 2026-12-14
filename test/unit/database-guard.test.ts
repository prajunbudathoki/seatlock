import { describe, expect, it } from 'vitest';
import { assertTestDatabase } from '../helpers/database.js';

describe('test database guard', () => {
  it('accepts a database whose name ends in _test', () => {
    expect(assertTestDatabase('postgres://u:p@localhost:5434/seatlock_test')).toContain('_test');
  });

  it('refuses any other database, so tests can never wipe dev data', () => {
    expect(() => assertTestDatabase('postgres://u:p@localhost:5434/seatlock')).toThrow(/_test/);
  });
});
