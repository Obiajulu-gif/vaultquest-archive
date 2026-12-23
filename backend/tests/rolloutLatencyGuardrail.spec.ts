import { describe, expect, it } from "vitest";
import {
  canOverrideLatencyGuardrail,
  evaluateLatency,
  percentile,
  type LatencyGuardrails,
  type LatencySample,
} from "../src/services/rolloutLatencyGuardrail.js";

// #1245 - feature flag rollout guardrails: latency budget.

const now = 1_000_000;
const rails: LatencyGuardrails = { minSamples: 5, windowMs: 60_000, maxP95Ms: 500 };
const make = (values: number[], at = now - 1000): LatencySample[] => values.map((ms) => ({ at, ms }));

describe("rollout latency guardrail (#1245)", () => {
  it("normal: p95 inside the budget is healthy", () => {
    const h = evaluateLatency(make([100, 120, 130, 140, 150, 160]), now, rails);
    expect(h.verdict).toBe("healthy");
    expect(h.p95Ms).toBe(160);
  });

  it("failure: p95 above the budget is breached", () => {
    const h = evaluateLatency(make([100, 100, 100, 100, 900, 950]), now, rails);
    expect(h.verdict).toBe("breached");
    expect(h.p95Ms).toBe(950);
  });

  it("retry: evaluating the same samples twice gives the same verdict", () => {
    const samples = make([100, 200, 300, 400, 900]);
    expect(evaluateLatency(samples, now, rails)).toEqual(evaluateLatency(samples, now, rails));
  });

  it("edge: too few samples never breach", () => {
    const h = evaluateLatency(make([9000, 9000]), now, rails);
    expect(h.verdict).toBe("insufficient_data");
  });

  it("edge: stale, future and invalid samples are excluded", () => {
    const samples = [
      ...make([100, 100, 100, 100, 100]),
      { at: now - 120_000, ms: 9999 },
      { at: now + 5_000, ms: 9999 },
      { at: now, ms: -1 },
      { at: now, ms: Number.NaN },
    ];
    const h = evaluateLatency(samples, now, rails);
    expect(h.samples).toBe(5);
    expect(h.discarded).toBe(2);
    expect(h.verdict).toBe("healthy");
  });

  it("percentile handles empty and single inputs", () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([7], 95)).toBe(7);
  });

  it("authorization: only admin/operator with a reason can override", () => {
    expect(canOverrideLatencyGuardrail({ role: "admin" }, "known batch job")).toBe(true);
    expect(canOverrideLatencyGuardrail({ role: "operator" }, "  ")).toBe(false);
    expect(canOverrideLatencyGuardrail({ role: "viewer" }, "reason")).toBe(false);
  });
});
