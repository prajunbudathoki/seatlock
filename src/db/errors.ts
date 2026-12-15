/**
 * Postgres reports constraint violations with a SQLSTATE code and the constraint's name.
 * Drizzle may wrap the driver error, so we look at the error and its `cause`.
 */
interface PgErrorLike {
  code?: unknown;
  constraint?: unknown;
}

function findPgError(err: unknown): PgErrorLike | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && typeof current === 'object' && current !== null; depth++) {
    if ('code' in current && typeof current.code === 'string') return current;
    current = 'cause' in current ? current.cause : undefined;
  }
  return undefined;
}

/** SQLSTATE 23505 = unique_violation. Pass a constraint name to match one specific constraint. */
export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const pgError = findPgError(err);
  if (pgError?.code !== '23505') return false;
  return constraint === undefined || pgError.constraint === constraint;
}
