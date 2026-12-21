import type { Logger } from './logger.js';

export interface PeriodicTask {
  /** Stops scheduling and waits for a run in progress to finish (for graceful shutdown). */
  stop(): Promise<void>;
}

/**
 * Runs `run` every `intervalMs`, for background jobs inside the API process (the expiry
 * sweeper, the reconciler, the simulated gateway's webhook dispatcher).
 *
 * - setTimeout AFTER each run, not setInterval: a slow run is never overlapped by the next one.
 * - Errors are logged, never thrown: a failed run must not crash the API; the next one retries.
 * - unref(): background work alone does not keep the process alive.
 */
export function startPeriodic(deps: {
  name: string;
  intervalMs: number;
  logger: Logger;
  run: () => Promise<void>;
}): PeriodicTask {
  const { name, intervalMs, logger, run } = deps;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = run()
        .catch((err: unknown) => {
          logger.error({ err, job: name }, 'background job failed');
        })
        .finally(() => {
          inFlight = undefined;
          schedule();
        });
    }, intervalMs);
    timer.unref();
  };

  schedule();
  logger.info({ job: name, intervalMs }, 'background job started');

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
