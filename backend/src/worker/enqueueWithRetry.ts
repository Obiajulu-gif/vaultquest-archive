/**
 * Retries an enqueue that backpressure rejected (#1211), waiting the delay the
 * queue asked for, so a short burst does not lose the job.
 */

import { QueueBackpressureError, type AdmissionOptions } from "./queueBackpressure.js";
import type { JobQueue } from "./jobWorker.js";
import type { EnqueueInput } from "./types.js";

export interface BackpressureRetryOptions {
  /** Total tries, including the first. */
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

export async function enqueueWithRetry<P>(
  queue: JobQueue,
  input: EnqueueInput<P>,
  retry: BackpressureRetryOptions = {},
  options?: AdmissionOptions
): ReturnType<JobQueue["enqueue"]> {
  const attempts = retry.attempts ?? 3;
  const sleep = retry.sleep ?? defaultSleep;

  for (let attempt = 1; ; attempt++) {
    try {
      return await queue.enqueue(input, options);
    } catch (err) {
      if (!(err instanceof QueueBackpressureError) || attempt >= attempts) throw err;
      await sleep(err.retryAfterMs);
    }
  }
}
