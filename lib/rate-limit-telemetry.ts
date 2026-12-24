/**
 * Rate-limit telemetry and abuse thresholds (#1279).
 *
 * A sliding-window limiter that also explains itself: every decision is
 * emitted as a telemetry event, and repeated limit breaches escalate a
 * subject through abuse tiers with a cooldown.
 *
 *   ok        -> under the soft threshold
 *   warn      -> over the soft threshold, still allowed (telemetry only)
 *   throttled -> over the limit for this window; Retry-After is returned
 *   blocked   -> breached the limit `abuse.blockAfterBreaches` times within
 *                `abuse.breachWindowMs`; rejected until the block expires
 *
 * The module is framework-free: pass `now()` and an event sink. It does not
 * replace @fastify/rate-limit in the backend (see backend/src/app.ts); it is
 * the policy + telemetry layer that callers (API routes, server actions) use.
 */

export type RateLimitRole = "ANONYMOUS" | "USER" | "OPERATOR" | "ADMIN" | "SYSTEM";

export interface RateLimitActor {
  id: string;
  role: RateLimitRole;
}

export interface RateLimitPolicy {
  /** Requests allowed per window. */
  limit: number;
  windowMs: number;
  /** Fraction of `limit` at which a `warn` event is emitted. Default 0.8. */
  warnRatio?: number;
  abuse?: {
    /** Throttle breaches within `breachWindowMs` that trigger a block. Default 3. */
    blockAfterBreaches?: number;
    breachWindowMs?: number;
    /** How long a block lasts. Default 15 minutes. */
    blockDurationMs?: number;
  };
  /** Roles that bypass limits. Their requests are still recorded. Default SYSTEM. */
  exemptRoles?: RateLimitRole[];
}

export type RateLimitOutcome = "ok" | "warn" | "throttled" | "blocked" | "exempt";

export interface RateLimitDecision {
  allowed: boolean;
  outcome: RateLimitOutcome;
  remaining: number;
  limit: number;
  /** Seconds until the caller may retry. 0 when allowed. */
  retryAfterSeconds: number;
  /** Headers to put on the HTTP response. */
  headers: Record<string, string>;
}

export interface RateLimitTelemetryEvent {
  type: "rate_limit.decision" | "rate_limit.blocked" | "rate_limit.unblocked";
  route: string;
  subject: string;
  outcome?: RateLimitOutcome;
  count?: number;
  limit?: number;
  breaches?: number;
  at: number;
  actorId?: string;
  detail?: string;
}

export type TelemetrySink = (event: RateLimitTelemetryEvent) => void | Promise<void>;

export class RateLimitConfigError extends Error {
  readonly code = "RATE_LIMIT_CONFIG_INVALID";
}

export class RateLimitAuthorizationError extends Error {
  readonly code = "RATE_LIMIT_UNAUTHORIZED";
}

interface SubjectState {
  hits: number[];
  breaches: number[];
  blockedUntil: number;
  lastThrottledWindow: number;
}

const ADMIN_ROLES = new Set<RateLimitRole>(["ADMIN", "SYSTEM"]);
const MAX_SUBJECTS = 50_000;

export function validatePolicy(policy: RateLimitPolicy): Required<RateLimitPolicy> & {
  abuse: Required<NonNullable<RateLimitPolicy["abuse"]>>;
} {
  if (!Number.isInteger(policy.limit) || policy.limit < 1) {
    throw new RateLimitConfigError("limit must be a positive integer");
  }
  if (!Number.isFinite(policy.windowMs) || policy.windowMs < 1000) {
    throw new RateLimitConfigError("windowMs must be at least 1000");
  }
  const warnRatio = policy.warnRatio ?? 0.8;
  if (!(warnRatio > 0 && warnRatio <= 1)) {
    throw new RateLimitConfigError("warnRatio must be in (0, 1]");
  }
  const abuse = {
    blockAfterBreaches: policy.abuse?.blockAfterBreaches ?? 3,
    breachWindowMs: policy.abuse?.breachWindowMs ?? policy.windowMs * 10,
    blockDurationMs: policy.abuse?.blockDurationMs ?? 15 * 60_000,
  };
  if (!Number.isInteger(abuse.blockAfterBreaches) || abuse.blockAfterBreaches < 1) {
    throw new RateLimitConfigError("abuse.blockAfterBreaches must be a positive integer");
  }
  if (abuse.breachWindowMs < policy.windowMs) {
    throw new RateLimitConfigError("abuse.breachWindowMs must be at least windowMs");
  }
  if (abuse.blockDurationMs < 1000) {
    throw new RateLimitConfigError("abuse.blockDurationMs must be at least 1000");
  }
  return {
    limit: policy.limit,
    windowMs: policy.windowMs,
    warnRatio,
    abuse,
    exemptRoles: policy.exemptRoles ?? ["SYSTEM"],
  };
}

export class RateLimitTelemetry {
  private readonly policy: ReturnType<typeof validatePolicy>;
  private readonly subjects = new Map<string, SubjectState>();
  private readonly now: () => number;
  private readonly sink: TelemetrySink;
  private sinkFailures = 0;

  constructor(
    readonly route: string,
    policy: RateLimitPolicy,
    opts: { now?: () => number; sink?: TelemetrySink } = {},
  ) {
    if (!route?.trim()) throw new RateLimitConfigError("route is required");
    this.policy = validatePolicy(policy);
    this.now = opts.now ?? Date.now;
    this.sink = opts.sink ?? (() => {});
  }

  /** Number of telemetry events the sink failed to accept. */
  get droppedEvents(): number {
    return this.sinkFailures;
  }

  /**
   * Record a request and decide whether it may proceed.
   * `subject` is the rate-limit key (actor id, or IP for anonymous callers).
   */
  hit(subject: string, actor?: RateLimitActor): RateLimitDecision {
    if (!subject?.trim()) throw new RateLimitConfigError("subject is required");
    const t = this.now();
    const { limit, windowMs, warnRatio, abuse, exemptRoles } = this.policy;
    const state = this.state(subject);

    state.hits = state.hits.filter((h) => h > t - windowMs);
    state.breaches = state.breaches.filter((b) => b > t - abuse.breachWindowMs);

    if (actor && exemptRoles.includes(actor.role)) {
      state.hits.push(t);
      return this.decide(subject, actor, "exempt", state.hits.length, 0);
    }

    if (state.blockedUntil > t) {
      return this.decide(subject, actor, "blocked", state.hits.length, Math.ceil((state.blockedUntil - t) / 1000));
    }
    if (state.blockedUntil !== 0) {
      state.blockedUntil = 0;
      state.breaches = [];
      this.emit({ type: "rate_limit.unblocked", route: this.route, subject, at: t, actorId: actor?.id });
    }

    if (state.hits.length >= limit) {
      // Count at most one breach per window, so a burst of rejected retries
      // inside one window does not escalate straight to a block.
      const windowIndex = Math.floor(t / windowMs);
      if (state.lastThrottledWindow !== windowIndex) {
        state.lastThrottledWindow = windowIndex;
        state.breaches.push(t);
      }
      if (state.breaches.length >= abuse.blockAfterBreaches) {
        state.blockedUntil = t + abuse.blockDurationMs;
        this.emit({
          type: "rate_limit.blocked",
          route: this.route,
          subject,
          breaches: state.breaches.length,
          at: t,
          actorId: actor?.id,
        });
        return this.decide(subject, actor, "blocked", state.hits.length, Math.ceil(abuse.blockDurationMs / 1000));
      }
      const oldest = state.hits[0];
      return this.decide(subject, actor, "throttled", state.hits.length, Math.max(1, Math.ceil((oldest + windowMs - t) / 1000)));
    }

    state.hits.push(t);
    const outcome = state.hits.length >= Math.ceil(limit * warnRatio) ? "warn" : "ok";
    return this.decide(subject, actor, outcome, state.hits.length, 0);
  }

  /** Lift a block and clear breach history. ADMIN or SYSTEM only. */
  unblock(subject: string, actor: RateLimitActor): void {
    if (!ADMIN_ROLES.has(actor.role)) {
      throw new RateLimitAuthorizationError("Only admins or system may lift rate-limit blocks");
    }
    const state = this.subjects.get(subject);
    if (!state) return;
    state.blockedUntil = 0;
    state.breaches = [];
    state.hits = [];
    this.emit({ type: "rate_limit.unblocked", route: this.route, subject, at: this.now(), actorId: actor.id, detail: "manual" });
  }

  /** Read-only view for dashboards. OPERATOR, ADMIN or SYSTEM. */
  snapshot(actor: RateLimitActor): Array<{ subject: string; requestsInWindow: number; breaches: number; blockedUntil: number | null }> {
    if (!["OPERATOR", "ADMIN", "SYSTEM"].includes(actor.role)) {
      throw new RateLimitAuthorizationError("Only operators may read rate-limit telemetry");
    }
    const t = this.now();
    return [...this.subjects.entries()]
      .map(([subject, s]) => ({
        subject,
        requestsInWindow: s.hits.filter((h) => h > t - this.policy.windowMs).length,
        breaches: s.breaches.filter((b) => b > t - this.policy.abuse.breachWindowMs).length,
        blockedUntil: s.blockedUntil > t ? s.blockedUntil : null,
      }))
      .sort((a, b) => a.subject.localeCompare(b.subject));
  }

  private state(subject: string): SubjectState {
    let s = this.subjects.get(subject);
    if (!s) {
      if (this.subjects.size >= MAX_SUBJECTS) this.evictIdle();
      s = { hits: [], breaches: [], blockedUntil: 0, lastThrottledWindow: -1 };
      this.subjects.set(subject, s);
    }
    return s;
  }

  /** Drop subjects with no recent activity and no active block. */
  private evictIdle(): void {
    const t = this.now();
    for (const [k, s] of this.subjects) {
      const idle = s.hits.every((h) => h <= t - this.policy.windowMs);
      const unblocked = s.blockedUntil <= t;
      const quiet = s.breaches.every((b) => b <= t - this.policy.abuse.breachWindowMs);
      if (idle && unblocked && quiet) this.subjects.delete(k);
    }
  }

  private decide(
    subject: string,
    actor: RateLimitActor | undefined,
    outcome: RateLimitOutcome,
    count: number,
    retryAfterSeconds: number,
  ): RateLimitDecision {
    const { limit } = this.policy;
    const allowed = outcome === "ok" || outcome === "warn" || outcome === "exempt";
    const remaining = outcome === "exempt" ? limit : Math.max(0, limit - count);
    const headers: Record<string, string> = {
      "RateLimit-Limit": String(limit),
      "RateLimit-Remaining": String(allowed ? remaining : 0),
    };
    if (!allowed) headers["Retry-After"] = String(retryAfterSeconds);
    this.emit({
      type: "rate_limit.decision",
      route: this.route,
      subject,
      outcome,
      count,
      limit,
      at: this.now(),
      actorId: actor?.id,
    });
    return { allowed, outcome, remaining: allowed ? remaining : 0, limit, retryAfterSeconds: allowed ? 0 : retryAfterSeconds, headers };
  }

  /** Telemetry must never change a rate-limit decision: sink errors are counted and dropped. */
  private emit(event: RateLimitTelemetryEvent): void {
    try {
      const r = this.sink(event);
      if (r && typeof (r as Promise<void>).catch === "function") {
        (r as Promise<void>).catch(() => {
          this.sinkFailures += 1;
        });
      }
    } catch {
      this.sinkFailures += 1;
    }
  }
}
