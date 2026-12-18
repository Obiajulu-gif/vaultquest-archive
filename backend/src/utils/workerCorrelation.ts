import { randomUUID } from "node:crypto";
import type { Logger } from "pino";

/**
 * Correlation IDs for background workers (issue #1218).
 *
 * API requests get their ID from `middleware/correlation.ts`; workers have no
 * request headers, so each job tick gets a generated ID that is attached to
 * every log line emitted while it runs.
 */
export async function withWorkerCorrelation<T>(
  logger: Logger,
  job: string,
  fn: (log: Logger, correlationId: string) => Promise<T>,
  incomingId?: string,
): Promise<T> {
  const correlationId = incomingId ?? randomUUID();
  const log = logger.child({ correlation_id: correlationId, job });

  log.info({ event: "worker_started" }, `${job} started`);
  const startedAt = Date.now();

  try {
    const result = await fn(log, correlationId);
    log.info(
      { event: "worker_completed", duration_ms: Date.now() - startedAt },
      `${job} completed`,
    );
    return result;
  } catch (err) {
    log.error(
      { event: "worker_failed", err, duration_ms: Date.now() - startedAt },
      `${job} failed`,
    );
    throw err;
  }
}
