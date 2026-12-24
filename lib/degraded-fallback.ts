import { BoundedCache, PUBLIC_SCOPE } from "./bounded-cache";

export type DependencyState = "healthy" | "degraded" | "unavailable";
export type FallbackAction = "allow" | "read-only" | "block";

export type DependencySnapshot = {
  name: string;
  state: DependencyState;
  checkedAt: string;
  detail?: string;
};

export function fallbackAction(state: DependencyState, critical = false): FallbackAction {
  if (state === "healthy") return "allow";
  if (state === "degraded") return critical ? "read-only" : "allow";
  return "block";
}

/** Evaluate dependencies deterministically and emit only state transitions. */
export function evaluateDegradedMode(
  dependencies: DependencySnapshot[],
  previous: Record<string, DependencyState> = {},
  onTransition?: (event: { dependency: string; from?: DependencyState; to: DependencyState; at: string }) => void,
) {
  const next: Record<string, DependencyState> = {};
  for (const dependency of dependencies) {
    next[dependency.name] = dependency.state;
    if (previous[dependency.name] !== dependency.state) {
      onTransition?.({ dependency: dependency.name, from: previous[dependency.name], to: dependency.state, at: dependency.checkedAt });
    }
  }
  return next;
}

/* ------------------------------------------------------------------------- */
/* #1215: dependency outage fallback                                          */
/* ------------------------------------------------------------------------- */

export type OperationKind = "read" | "write";

export class DependencyUnavailableError extends Error {
  readonly code = "DEPENDENCY_UNAVAILABLE";
  readonly retryable = true;
  constructor(
    readonly dependency: string,
    readonly retryAfterMs: number,
    readonly cause?: unknown,
  ) {
    super(`Dependency ${dependency} is unavailable; retry after ${retryAfterMs}ms.`);
    this.name = "DependencyUnavailableError";
  }
}

export class FallbackAuthorizationError extends Error {
  readonly code = "FALLBACK_FORBIDDEN";
  readonly retryable = false;
  constructor(readonly dependency: string) {
    super(`Not authorized to call ${dependency}.`);
    this.name = "FallbackAuthorizationError";
  }
}

export type CircuitState = "closed" | "open" | "half-open";

/**
 * Per-dependency circuit breaker. After `failureThreshold` consecutive failed
 * calls the circuit opens and live calls are skipped for `cooldownMs`; the next
 * call after that is a single half-open probe that closes or re-opens it.
 */
export class DependencyCircuit {
  private failures = 0;
  private openedAt: number | null = null;
  private probing = false;

  constructor(
    readonly name: string,
    private readonly options: { failureThreshold?: number; cooldownMs?: number; now?: () => number } = {},
  ) {}

  private get threshold() { return this.options.failureThreshold ?? 3; }
  private get cooldownMs() { return this.options.cooldownMs ?? 30_000; }
  private now() { return (this.options.now ?? Date.now)(); }

  get state(): CircuitState {
    if (this.openedAt === null) return "closed";
    return this.now() - this.openedAt >= this.cooldownMs ? "half-open" : "open";
  }

  /** Remaining cooldown, used as the `retryAfterMs` hint while open. */
  retryAfterMs(): number {
    if (this.openedAt === null) return 0;
    return Math.max(0, this.cooldownMs - (this.now() - this.openedAt));
  }

  /** True when a live call may be attempted now (claims the probe slot when half-open). */
  tryAcquire(): boolean {
    const state = this.state;
    if (state === "closed") return true;
    if (state === "open" || this.probing) return false;
    this.probing = true;
    return true;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.openedAt = null;
    this.probing = false;
  }

  recordFailure(): void {
    this.failures++;
    if (this.probing || this.failures >= this.threshold) this.openedAt = this.now();
    this.probing = false;
  }

  /** Map circuit state onto the existing degraded-mode vocabulary. */
  snapshot(checkedAt = new Date(this.now()).toISOString()): DependencySnapshot {
    const state: DependencyState =
      this.state === "closed" ? (this.failures > 0 ? "degraded" : "healthy") : this.state === "half-open" ? "degraded" : "unavailable";
    return { name: this.name, state, checkedAt, detail: `circuit=${this.state} failures=${this.failures}` };
  }
}

export interface RetryPolicy {
  /** Total live attempts per call, including the first. Default 3. */
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export interface FallbackCallOptions<T> {
  circuit: DependencyCircuit;
  kind: OperationKind;
  /** Called first, before any live call or fallback. Return false to deny. */
  authorize: () => boolean | Promise<boolean>;
  retry?: RetryPolicy;
  /** Errors for which this returns false fail fast (no retry, no breaker trip). Default: all retryable. */
  isRetryable?: (error: unknown) => boolean;
  /** Last-known-good cache used for reads when the live call fails. */
  fallback?: { cache: BoundedCache<T>; key: string; scope?: string };
  sleep?: (ms: number) => Promise<void>;
  onEvent?: (event: FallbackEvent) => void;
}

export type FallbackEvent =
  | { type: "retry"; dependency: string; attempt: number; delayMs: number }
  | { type: "fallback-served"; dependency: string; key: string; ageMs: number }
  | { type: "short-circuit"; dependency: string; retryAfterMs: number };

export interface FallbackResult<T> {
  value: T;
  source: "live" | "fallback";
  /** True when `value` came from a cache entry older than its TTL or source version. */
  stale: boolean;
  attempts: number;
  dependency: DependencySnapshot;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Call a dependency with retry, a circuit breaker and a read-only fallback.
 *
 * - Authorization runs first; a denied caller never sees live or cached data.
 * - Reads: on outage, serve the last-known-good cached value (marked stale where
 *   applicable). With no usable cache entry, throw DependencyUnavailableError.
 * - Writes: never served from cache and never silently queued; on outage throw
 *   DependencyUnavailableError with a retry hint so the caller can retry later.
 * - Successful live reads refresh the fallback cache.
 */
export async function callWithDependencyFallback<T>(
  live: () => Promise<T>,
  options: FallbackCallOptions<T>,
): Promise<FallbackResult<T>> {
  const { circuit, kind } = options;
  if (!(await options.authorize())) throw new FallbackAuthorizationError(circuit.name);

  const attemptsAllowed = Math.max(1, options.retry?.attempts ?? 3);
  const baseDelay = options.retry?.baseDelayMs ?? 100;
  const maxDelay = options.retry?.maxDelayMs ?? 2_000;
  const sleep = options.sleep ?? defaultSleep;
  const isRetryable = options.isRetryable ?? (() => true);

  let attempts = 0;
  let lastError: unknown;
  while (attempts < attemptsAllowed) {
    if (!circuit.tryAcquire()) {
      options.onEvent?.({ type: "short-circuit", dependency: circuit.name, retryAfterMs: circuit.retryAfterMs() });
      break;
    }
    attempts++;
    try {
      const value = await live();
      circuit.recordSuccess();
      if (kind === "read" && options.fallback) {
        options.fallback.cache.set(options.fallback.key, value, { scope: options.fallback.scope ?? PUBLIC_SCOPE });
      }
      return { value, source: "live", stale: false, attempts, dependency: circuit.snapshot() };
    } catch (error) {
      lastError = error;
      if (!isRetryable(error)) throw error; // caller bug / validation: not an outage
      circuit.recordFailure();
      if (attempts < attemptsAllowed && circuit.state === "closed") {
        const delayMs = Math.min(maxDelay, baseDelay * 2 ** (attempts - 1));
        options.onEvent?.({ type: "retry", dependency: circuit.name, attempt: attempts, delayMs });
        await sleep(delayMs);
      } else {
        break;
      }
    }
  }

  if (kind === "read" && options.fallback) {
    const cached = options.fallback.cache.get(options.fallback.key, { scope: options.fallback.scope ?? PUBLIC_SCOPE });
    if (cached.status !== "miss") {
      options.onEvent?.({ type: "fallback-served", dependency: circuit.name, key: options.fallback.key, ageMs: cached.ageMs ?? 0 });
      return { value: cached.value as T, source: "fallback", stale: cached.status === "stale", attempts, dependency: circuit.snapshot() };
    }
  }
  throw new DependencyUnavailableError(circuit.name, Math.max(circuit.retryAfterMs(), baseDelay), lastError);
}
