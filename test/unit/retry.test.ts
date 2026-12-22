import { describe, expect, it } from 'vitest';
import { withTransactionRetry } from '../../src/db/retry.js';
import { retryReason } from '../../src/lib/metrics.js';

const pgError = (code: string) => Object.assign(new Error(code), { code });

describe('withTransactionRetry', () => {
  it('reports each retry, and the metrics label names the reason', async () => {
    const reasons: string[] = [];
    let calls = 0;
    const result = await withTransactionRetry(
      () => {
        calls += 1;
        if (calls === 1) return Promise.reject(pgError('40P01'));
        if (calls === 2) return Promise.reject(pgError('40001'));
        return Promise.resolve('done');
      },
      { onRetry: (err) => reasons.push(retryReason((err as { code: string }).code)) },
    );
    expect(result).toBe('done');
    expect(reasons).toEqual(['deadlock', 'serialization']);
  });

  it('does not retry (or report) other errors', async () => {
    let reported = 0;
    await expect(
      withTransactionRetry(() => Promise.reject(pgError('23505')), {
        onRetry: () => (reported += 1),
      }),
    ).rejects.toThrow('23505');
    expect(reported).toBe(0);
  });
});
