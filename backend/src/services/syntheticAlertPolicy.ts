/**
 * Alert policy for synthetic journey monitoring (#1241).
 *
 * `SyntheticMonitor` produces one result per run. This policy decides when a
 * result becomes an alert, so a single flaky run does not page anyone but a
 * broken journey does.
 *
 * Paths:
 *  - normal: a passing run closes any open alert.
 *  - failure: `failureThreshold` consecutive failing runs open an alert.
 *  - retry: transient blame (network, rate_limit) needs one extra failure
 *    before alerting, because the next run usually recovers on its own.
 *  - authorization: `auth_config` blame (401/403) alerts on the first failure;
 *    retrying cannot fix a bad credential or CSRF setup.
 *
 * Edge cases and recovery:
 *  - A `degraded` run (budget exceeded, no failure) never opens an alert but
 *    does not close an open one either.
 *  - State is in memory: a restart forgets the streak, which can delay an alert
 *    by up to `failureThreshold` runs but never raises a false one.
 *  - To roll back, stop calling `evaluate`; the monitor itself is unchanged.
 */
import type { SyntheticRunResult } from "./syntheticMonitor.js";

export type AlertAction = "none" | "open" | "update" | "resolve";

export interface AlertDecision {
  action: AlertAction;
  /** Consecutive failing runs including this one. */
  consecutiveFailures: number;
  blame: string | null;
  reason: string;
}

export interface SyntheticAlertPolicyOptions {
  failureThreshold?: number;
  transientBlames?: readonly string[];
  immediateBlames?: readonly string[];
}

const DEFAULT_TRANSIENT = ["network", "rate_limit"] as const;
const DEFAULT_IMMEDIATE = ["auth_config", "middleware_csrf"] as const;

export class SyntheticAlertPolicy {
  private readonly threshold: number;
  private readonly transient: ReadonlySet<string>;
  private readonly immediate: ReadonlySet<string>;
  private failures = 0;
  private open = false;

  constructor(opts: SyntheticAlertPolicyOptions = {}) {
    this.threshold = Math.max(1, Math.floor(opts.failureThreshold ?? 2));
    this.transient = new Set(opts.transientBlames ?? DEFAULT_TRANSIENT);
    this.immediate = new Set(opts.immediateBlames ?? DEFAULT_IMMEDIATE);
  }

  get isOpen(): boolean {
    return this.open;
  }

  evaluate(result: Pick<SyntheticRunResult, "status" | "blame">): AlertDecision {
    const blame = result.blame ?? null;

    if (result.status === "pass") {
      const wasOpen = this.open;
      this.failures = 0;
      this.open = false;
      return {
        action: wasOpen ? "resolve" : "none",
        consecutiveFailures: 0,
        blame: null,
        reason: wasOpen ? "journey recovered" : "journey healthy",
      };
    }

    if (result.status === "degraded") {
      return {
        action: "none",
        consecutiveFailures: this.failures,
        blame,
        reason: "latency budget exceeded without a failure",
      };
    }

    this.failures += 1;
    const needed = blame && this.immediate.has(blame)
      ? 1
      : this.threshold + (blame && this.transient.has(blame) ? 1 : 0);

    if (this.failures < needed) {
      return {
        action: "none",
        consecutiveFailures: this.failures,
        blame,
        reason: `failure ${this.failures}/${needed} before alerting`,
      };
    }
    const action: AlertAction = this.open ? "update" : "open";
    this.open = true;
    return {
      action,
      consecutiveFailures: this.failures,
      blame,
      reason: `journey failing for ${this.failures} consecutive run(s)`,
    };
  }
}
