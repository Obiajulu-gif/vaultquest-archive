/**
 * Latency guardrail for feature flag rollouts (#1245).
 *
 * `FeatureFlagRolloutGuard` already rolls a flag back on a high error rate.
 * A rollout can also degrade responses without failing them, so this adds a
 * pure p95 latency check that uses the same window and minimum-sample rules.
 *
 * Paths:
 *  - normal: enough samples and p95 within budget -> `healthy`.
 *  - failure: p95 above `maxP95Ms` -> `breached` (the caller rolls back).
 *  - retry: evaluation is a pure function of the samples, so repeating it
 *    with the same input gives the same verdict; no state is kept.
 *  - authorization: `canOverrideLatencyGuardrail` lets only admin/operator
 *    keep a breached rollout running, and an override needs a reason.
 *
 * Edge cases and recovery:
 *  - Too few samples in the window -> `insufficient_data`, never a breach, so
 *    a quiet flag is not rolled back on noise (same rule as `minSamples`).
 *  - Samples older than `windowMs` are ignored; negative or non-finite
 *    latencies are dropped and counted in `discarded`.
 *  - After a rollback, recover by re-running the rollout once the p95 of fresh
 *    samples is back under budget.
 */
import { DEFAULT_GUARDRAILS, type RolloutGuardrails } from "./featureFlagRollout.js";

export interface LatencyGuardrails extends Pick<RolloutGuardrails, "minSamples" | "windowMs"> {
  /** p95 latency budget in milliseconds. */
  maxP95Ms: number;
}

export const DEFAULT_LATENCY_GUARDRAILS: LatencyGuardrails = {
  minSamples: DEFAULT_GUARDRAILS.minSamples,
  windowMs: DEFAULT_GUARDRAILS.windowMs,
  maxP95Ms: 800,
};

export interface LatencySample {
  at: number;
  ms: number;
}

export type LatencyVerdict = "healthy" | "breached" | "insufficient_data";

export interface LatencyHealth {
  verdict: LatencyVerdict;
  samples: number;
  discarded: number;
  p95Ms: number | null;
  maxP95Ms: number;
}

/** Nearest-rank percentile over an ascending-sorted list. */
export function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export function evaluateLatency(
  samples: LatencySample[],
  now: number,
  guardrails: LatencyGuardrails = DEFAULT_LATENCY_GUARDRAILS,
): LatencyHealth {
  let discarded = 0;
  const inWindow: number[] = [];
  for (const s of samples) {
    if (!Number.isFinite(s.ms) || s.ms < 0 || !Number.isFinite(s.at)) {
      discarded++;
    } else if (now - s.at <= guardrails.windowMs && s.at <= now) {
      inWindow.push(s.ms);
    }
  }
  inWindow.sort((a, b) => a - b);
  const p95Ms = percentile(inWindow, 95);
  const base = { samples: inWindow.length, discarded, p95Ms, maxP95Ms: guardrails.maxP95Ms };
  if (inWindow.length < guardrails.minSamples) return { ...base, verdict: "insufficient_data" };
  return { ...base, verdict: (p95Ms as number) > guardrails.maxP95Ms ? "breached" : "healthy" };
}

const OVERRIDE_ROLES = new Set(["admin", "operator"]);

export function canOverrideLatencyGuardrail(actor: { role: string }, reason: string): boolean {
  return OVERRIDE_ROLES.has(actor.role) && reason.trim().length > 0;
}
