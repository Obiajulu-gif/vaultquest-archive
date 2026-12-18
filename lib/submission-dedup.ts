/**
 * Duplicate-submission guard for client and worker write paths (#1178).
 *
 * Double-clicks, retried fetches, multiple tabs and webhook redeliveries can send
 * the same write several times at once. `SubmissionDeduplicator.submit` makes
 * that safe:
 *
 * - Concurrent duplicates (same actor + idempotency key + payload) share one
 *   in-flight execution: the handler runs once and every caller gets its result.
 * - Duplicates that arrive after success replay the stored result for `ttlMs`.
 * - Reusing a key with a different payload is rejected (IdempotencyConflictError)
 *   instead of silently returning the earlier result.
 * - A failed execution releases the key, so a retry runs the handler again.
 * - Keys are scoped per actor; authorization is checked before a key is reserved,
 *   so a denied caller can neither run the handler nor read another actor's result.
 *
 * This mirrors the backend IdempotencyService contract (docs/IDEMPOTENCY.md) for
 * in-process callers; the database remains the source of truth across processes.
 */

import { BoundedCache } from "./bounded-cache";

export type SubmissionOutcome = "executed" | "joined" | "replayed";

export interface SubmissionRequest<P> {
  actorId: string;
  idempotencyKey: string;
  payload: P;
}

export interface SubmissionResult<R> {
  outcome: SubmissionOutcome;
  value: R;
}

export class IdempotencyConflictError extends Error {
  readonly code = "IDEMPOTENCY_KEY_REUSED";
  readonly retryable = false;
  constructor(readonly idempotencyKey: string) {
    super(`Idempotency key ${idempotencyKey} was already used with a different payload.`);
    this.name = "IdempotencyConflictError";
  }
}

export class SubmissionAuthorizationError extends Error {
  readonly code = "SUBMISSION_FORBIDDEN";
  readonly retryable = false;
  constructor(readonly actorId: string) {
    super(`Actor ${actorId} is not authorized to submit this operation.`);
    this.name = "SubmissionAuthorizationError";
  }
}

export class InvalidIdempotencyKeyError extends Error {
  readonly code = "IDEMPOTENCY_KEY_INVALID";
  readonly retryable = false;
  constructor() {
    super("Idempotency key must be 8-128 characters of [A-Za-z0-9_.:-].");
    this.name = "InvalidIdempotencyKeyError";
  }
}

const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,128}$/;

/** Deterministic JSON with sorted object keys, so key order never causes a false conflict. */
export function payloadFingerprint(payload: unknown): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === "object" && !(value instanceof Date)) {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .sort()
          .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
          .map((k) => [k, normalize((value as Record<string, unknown>)[k])]),
      );
    }
    if (typeof value === "bigint") return `${value}n`;
    return value;
  };
  return JSON.stringify(normalize(payload)) ?? "undefined";
}

interface InFlight<R> {
  fingerprint: string;
  promise: Promise<R>;
}

interface Completed<R> {
  fingerprint: string;
  value: R;
}

export interface SubmissionDeduplicatorOptions<P> {
  /** How long a completed result is replayed. Default 24h, matching the backend. */
  ttlMs?: number;
  /** Bound on remembered completed submissions. Default 1000. */
  maxEntries?: number;
  /** Checked before reserving the key. Default: allow. */
  authorize?: (request: SubmissionRequest<P>) => boolean | Promise<boolean>;
  now?: () => number;
}

export class SubmissionDeduplicator<P, R> {
  private readonly inFlight = new Map<string, InFlight<R>>();
  private readonly completed: BoundedCache<Completed<R>>;
  private readonly authorize: (request: SubmissionRequest<P>) => boolean | Promise<boolean>;

  constructor(options: SubmissionDeduplicatorOptions<P> = {}) {
    this.completed = new BoundedCache<Completed<R>>({
      maxEntries: options.maxEntries ?? 1000,
      ttlMs: options.ttlMs ?? 24 * 60 * 60 * 1000,
      maxStaleMs: 0,
      now: options.now,
    });
    this.authorize = options.authorize ?? (() => true);
  }

  async submit(request: SubmissionRequest<P>, handler: (payload: P) => Promise<R>): Promise<SubmissionResult<R>> {
    if (!KEY_PATTERN.test(request.idempotencyKey)) throw new InvalidIdempotencyKeyError();
    // Authorization is synchronous with respect to reservation: nothing below
    // runs for a denied caller, so it cannot poison or observe the key.
    if (!(await this.authorize(request))) throw new SubmissionAuthorizationError(request.actorId);

    const fingerprint = payloadFingerprint(request.payload);
    const scope = request.actorId;
    const key = request.idempotencyKey;
    const slot = `${scope}\u0000${key}`;

    const done = this.completed.get(key, { scope });
    if (done.status === "fresh" && done.value) {
      if (done.value.fingerprint !== fingerprint) throw new IdempotencyConflictError(key);
      return { outcome: "replayed", value: done.value.value };
    }

    const running = this.inFlight.get(slot);
    if (running) {
      if (running.fingerprint !== fingerprint) throw new IdempotencyConflictError(key);
      return { outcome: "joined", value: await running.promise };
    }

    // Reserve synchronously (no await between the check above and this set), so
    // concurrent callers in the same tick always see the reservation.
    const promise = (async () => {
      try {
        const value = await handler(request.payload);
        this.completed.set(key, { fingerprint, value }, { scope });
        return value;
      } finally {
        this.inFlight.delete(slot);
      }
    })();
    this.inFlight.set(slot, { fingerprint, promise });
    return { outcome: "executed", value: await promise };
  }

  /** Number of submissions currently executing (for diagnostics and tests). */
  get pending(): number {
    return this.inFlight.size;
  }
}
