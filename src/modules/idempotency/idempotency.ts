import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { Response } from 'express';
import { z } from 'zod';
import type { Database, Transaction } from '../../db/client.js';
import { isLockTimeout, pgErrorCode } from '../../db/errors.js';
import { withTransactionRetry } from '../../db/retry.js';
import { idempotencyKeys } from '../../db/schema/index.js';
import { AppError } from '../../http/errors.js';
import type { Logger } from '../../lib/logger.js';
import { retryReason, type Metrics } from '../../lib/metrics.js';

/** Identifies one logical request: who sent it, under which key, and what exactly it asked for. */
export interface IdempotencyContext {
  userId: string;
  key: string;
  fingerprint: string;
}

/** The response a unit of work produced, as it will be stored and replayed. */
export interface StoredResponse {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export interface TransactionResult extends StoredResponse {
  /** True when this is a stored response from an earlier request with the same key. */
  replayed: boolean;
}

const keySchema = z.uuid();

/**
 * Reads the Idempotency-Key header. A client-generated UUID (PRD §8): random enough that two
 * different intents never share one by accident.
 */
export function parseIdempotencyKey(
  header: string | undefined,
  options: { required: true },
): string;
export function parseIdempotencyKey(
  header: string | undefined,
  options: { required: false },
): string | undefined;
export function parseIdempotencyKey(
  header: string | undefined,
  { required }: { required: boolean },
): string | undefined {
  if (header === undefined || header === '') {
    if (!required) return undefined;
    throw new AppError(400, 'Idempotency-Key header required', {
      type: '/problems/idempotency-key-required',
      detail: 'Send a new random UUID in Idempotency-Key, and the same one when retrying.',
    });
  }
  const parsed = keySchema.safeParse(header);
  if (!parsed.success) {
    throw new AppError(400, 'Invalid Idempotency-Key', {
      type: '/problems/idempotency-key-invalid',
      detail: 'Idempotency-Key must be a UUID.',
    });
  }
  return parsed.data;
}

/** JSON with object keys sorted, so {a,b} and {b,a} fingerprint the same. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256 of method + path + validated body (PRD §8). */
export function requestFingerprint(method: string, path: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method.toUpperCase()} ${path}\n${canonicalJson(body)}`)
    .digest('hex');
}

/**
 * Runs `work` in one transaction and, if an idempotency context is given, makes it idempotent
 * (PRD §8, ADR-012):
 *
 *   BEGIN
 *     pg_try_advisory_xact_lock(user, key)   not acquired → 409, same request still running
 *     stored row for (user, key)?            same fingerprint → replay it · different → 422
 *     work(tx)
 *     INSERT the response under (user, key)
 *   COMMIT
 *
 * The work and the record of it commit together or not at all. So there is never an order
 * without its key record, and no stuck "in progress" row after a crash: rollback removes
 * everything, and the client's retry runs normally. Rejections (thrown errors) roll back too,
 * so only successful responses are ever stored; a retry after a 409 or 503 runs again.
 *
 * Also sets lock_timeout and turns a lock timeout into 503 for every caller (FR-10a).
 */
export async function runInTransaction(
  db: Database,
  idempotency: IdempotencyContext | undefined,
  deps: { logger: Logger; keyTtlSeconds: number; metrics?: Metrics | undefined },
  work: (tx: Transaction) => Promise<StoredResponse>,
): Promise<TransactionResult> {
  try {
    return await withTransactionRetry(
      () =>
        db.orm.transaction(async (tx) => {
          await tx.execute(`SET LOCAL lock_timeout = '3s'`);

          if (idempotency) {
            const replay = await claimKey(tx, idempotency, deps.keyTtlSeconds);
            if (replay) return { ...replay, replayed: true };
          }

          const response = await work(tx);

          if (idempotency) {
            await tx.insert(idempotencyKeys).values({
              userId: idempotency.userId,
              key: idempotency.key,
              fingerprint: idempotency.fingerprint,
              responseStatus: response.status,
              responseBody: response.body,
              responseHeaders: response.headers ?? {},
            });
          }
          return { ...response, replayed: false };
        }),
      {
        logger: deps.logger,
        onRetry: (err) =>
          deps.metrics?.transactionRetries.inc({ reason: retryReason(pgErrorCode(err)) }),
      },
    );
  } catch (err) {
    if (isLockTimeout(err)) {
      deps.metrics?.lockTimeouts.inc();
      throw new AppError(503, 'Seats are busy, try again', {
        type: '/problems/lock-timeout',
        headers: { 'Retry-After': '1' },
        cause: err,
      });
    }
    throw err;
  }
}

/**
 * Takes this key for the rest of the transaction, or explains why we cannot run.
 * Returns the stored response when the request already completed.
 */
async function claimKey(
  tx: Transaction,
  { userId, key, fingerprint }: IdempotencyContext,
  keyTtlSeconds: number,
): Promise<StoredResponse | undefined> {
  // A transaction-scoped advisory lock on hash(user, key). The `try` variant never waits: if the
  // same request is running right now, answer 409 at once instead of queueing behind it. The lock
  // is released at COMMIT, after the transaction's rows are visible, so whoever takes it next
  // sees the stored row. A hash collision between two different keys could only cause a
  // spurious 409, never a wrong replay (the row lookup below uses the real key).
  const { rows } = await tx.execute<{ locked: boolean }>(
    sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`${userId}:${key}`}, 0)) AS locked`,
  );
  if (!rows[0]?.locked) {
    throw new AppError(409, 'A request with this Idempotency-Key is in progress', {
      type: '/problems/idempotency-key-in-use',
      detail: 'Retry shortly with the same key to receive its result.',
      headers: { 'Retry-After': '1' },
    });
  }

  const sameKey = and(eq(idempotencyKeys.userId, userId), eq(idempotencyKeys.key, key));
  // Retention (PRD §8): an expired record is forgotten, so the key starts fresh. Safe to delete
  // here because we hold the key's lock.
  await tx
    .delete(idempotencyKeys)
    .where(
      and(
        sameKey,
        sql`${idempotencyKeys.createdAt} <= now() - make_interval(secs => ${keyTtlSeconds})`,
      ),
    );

  const [stored] = await tx.select().from(idempotencyKeys).where(sameKey);
  if (!stored) return undefined;
  if (stored.fingerprint !== fingerprint) {
    throw new AppError(422, 'Idempotency-Key reused for a different request', {
      type: '/problems/idempotency-key-reused',
      detail: 'Each Idempotency-Key belongs to one request. Use a new key for a new request.',
    });
  }
  return {
    status: stored.responseStatus,
    body: stored.responseBody,
    headers: stored.responseHeaders,
  };
}

/** Sends a (possibly replayed) result. Replays are marked so clients and logs can tell. */
export function sendResult(res: Response, result: TransactionResult): void {
  if (result.headers) res.set(result.headers);
  if (result.replayed) res.set('Idempotent-Replayed', 'true');
  res.status(result.status).json(result.body);
}
