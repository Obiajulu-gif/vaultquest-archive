/**
 * #1224 - cancellation cleanup for long jobs.
 *
 * A long job acquires things as it goes (temp files, leases, partial rows,
 * timers). `runCancellable` gives the handler a `CancellationScope` so each
 * acquisition registers its undo step. When the job is cancelled, times out or
 * throws, the registered cleanups run once, newest first, so dependent
 * resources are released before the ones they depend on.
 *
 * Paths:
 *  - normal: the handler returns; cleanups are discarded (`commit`) unless
 *    `cleanupOnSuccess` is set for scratch resources.
 *  - cancel: the signal aborts; the handler sees `scope.throwIfCancelled()` and
 *    stops at its next checkpoint, then cleanups run and the outcome is
 *    `cancelled`.
 *  - failure: a handler error runs the same cleanups and is rethrown unchanged
 *    so queue retry / dead-letter handling still applies.
 *  - cleanup failure: one failing cleanup never skips the others; failures are
 *    collected in `cleanupErrors` (stable codes only, never messages).
 *
 * Edge cases and recovery:
 *  - Cleanups must be idempotent: after a crash the same cleanup may be run
 *    again by a recovery sweep.
 *  - A cleanup that hangs is cut off after `cleanupTimeoutMs`; its name is
 *    reported in `cleanupErrors` as `TIMEOUT` and the rest still run.
 *  - Cancelling twice, or cancelling after completion, is a no-op.
 */

export class JobCancelledError extends Error {
  readonly code = "JOB_CANCELLED";
  constructor(reason?: string) {
    super(reason ? `job cancelled: ${reason}` : "job cancelled");
    this.name = "JobCancelledError";
  }
}

export interface CleanupFailure {
  name: string;
  code: "ERROR" | "TIMEOUT";
}

export interface CancellationScope {
  readonly signal: AbortSignal;
  /** Registers an undo step; runs newest-first on cancel/failure. Returns a disposer that removes it. */
  onCleanup(name: string, fn: () => void | Promise<void>): () => void;
  /** Throws `JobCancelledError` when cancellation was requested. Call between units of work. */
  throwIfCancelled(): void;
}

export type CancellableOutcome<T> =
  | { status: "completed"; result: T; cleanupErrors: CleanupFailure[] }
  | { status: "cancelled"; cleaned: string[]; cleanupErrors: CleanupFailure[] };

export interface RunCancellableOptions {
  /** External cancel signal (operator action, shutdown, deadline). */
  signal?: AbortSignal;
  cleanupTimeoutMs?: number;
  /** Also run cleanups after a successful run (for scratch resources). */
  cleanupOnSuccess?: boolean;
}

export const DEFAULT_CLEANUP_TIMEOUT_MS = 10_000;

function withTimeout(p: Promise<void>, ms: number): Promise<"ok" | "timeout"> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve("timeout"), ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve("ok");
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export async function runCancellable<T>(
  handler: (scope: CancellationScope) => Promise<T>,
  opts: RunCancellableOptions = {},
): Promise<CancellableOutcome<T>> {
  const controller = new AbortController();
  const external = opts.signal;
  const onAbort = () => controller.abort(external?.reason);
  if (external) {
    if (external.aborted) onAbort();
    else external.addEventListener("abort", onAbort, { once: true });
  }

  const cleanups: { name: string; fn: () => void | Promise<void> }[] = [];
  const scope: CancellationScope = {
    signal: controller.signal,
    onCleanup(name, fn) {
      const entry = { name, fn };
      cleanups.push(entry);
      return () => {
        const i = cleanups.indexOf(entry);
        if (i >= 0) cleanups.splice(i, 1);
      };
    },
    throwIfCancelled() {
      if (controller.signal.aborted) {
        const r = controller.signal.reason;
        throw new JobCancelledError(typeof r === "string" ? r : undefined);
      }
    },
  };

  const runCleanups = async () => {
    const cleaned: string[] = [];
    const cleanupErrors: CleanupFailure[] = [];
    const timeoutMs = opts.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
    // Newest first; draining the list makes a second call a no-op.
    while (cleanups.length > 0) {
      const { name, fn } = cleanups.pop()!;
      try {
        const outcome = await withTimeout(Promise.resolve().then(fn), timeoutMs);
        if (outcome === "timeout") cleanupErrors.push({ name, code: "TIMEOUT" });
        else cleaned.push(name);
      } catch {
        cleanupErrors.push({ name, code: "ERROR" });
      }
    }
    return { cleaned, cleanupErrors };
  };

  try {
    const result = await handler(scope);
    scope.throwIfCancelled();
    let cleanupErrors: CleanupFailure[] = [];
    if (opts.cleanupOnSuccess) cleanupErrors = (await runCleanups()).cleanupErrors;
    else cleanups.length = 0;
    return { status: "completed", result, cleanupErrors };
  } catch (err) {
    const { cleaned, cleanupErrors } = await runCleanups();
    if (err instanceof JobCancelledError) return { status: "cancelled", cleaned, cleanupErrors };
    throw err;
  } finally {
    external?.removeEventListener("abort", onAbort);
  }
}
