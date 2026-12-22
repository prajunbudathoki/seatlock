import { setTimeout as sleep } from 'node:timers/promises';
import type { Logger } from '../lib/logger.js';
import { isRetryableTransactionError } from './errors.js';

/**
 * Runs a whole transaction again when Postgres aborted it with a deadlock or serialization
 * failure (ADR-002). The callback must be the ENTIRE transaction: retrying one statement inside a
 * transaction that Postgres already aborted is impossible.
 *
 * Backoff with random jitter, so two transactions that collided do not retry in lockstep and
 * collide again.
 */
export async function withTransactionRetry<T>(
  run: () => Promise<T>,
  {
    attempts = 3,
    logger,
    onRetry,
  }: { attempts?: number; logger?: Logger; onRetry?: (err: unknown) => void } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (attempt >= attempts || !isRetryableTransactionError(err)) throw err;
      const delayMs = 10 * 2 ** attempt + Math.random() * 20;
      logger?.warn({ err, attempt, delayMs }, 'retrying transaction');
      onRetry?.(err);
      await sleep(delayMs);
    }
  }
}
