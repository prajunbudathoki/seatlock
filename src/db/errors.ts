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

/** The Postgres SQLSTATE of an error (or its cause), if it came from Postgres. */
export function pgErrorCode(err: unknown): string | undefined {
  const code = findPgError(err)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * 40P01 deadlock_detected: Postgres found two transactions waiting on each other and aborted one.
 * 40001 serialization_failure: a concurrent change made this transaction's result unsafe.
 * Both mean "nothing was written; running the same transaction again is correct".
 */
export function isRetryableTransactionError(err: unknown): boolean {
  const code = pgErrorCode(err);
  return code === '40P01' || code === '40001';
}

/** 55P03 lock_not_available: we gave up waiting for a row lock (SET LOCAL lock_timeout). */
export function isLockTimeout(err: unknown): boolean {
  return pgErrorCode(err) === '55P03';
}
