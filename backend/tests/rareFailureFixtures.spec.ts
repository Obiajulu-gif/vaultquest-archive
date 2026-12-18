import { describe, expect, it } from "vitest";
import { validateRepairScenario } from "../src/services/repairScenarioFixtures.js";
import {
  RARE_FAILURE_KINDS,
  generateRareFailure,
  generateRareFailureSuite,
  type RareFailureKind,
} from "../src/services/rareFailureFixtures.js";

// #1235 - rare-failure fixture generators.

describe("rare failure fixtures (#1235)", () => {
  it("normal: every kind yields a valid repair scenario", () => {
    for (const kind of RARE_FAILURE_KINDS) {
      expect(validateRepairScenario(generateRareFailure(kind, 7))).toBe(true);
    }
  });

  it("retry: the same kind and seed is byte-identical, a different seed differs", () => {
    const a = generateRareFailure("stuck_pending_event", 42);
    expect(JSON.stringify(generateRareFailure("stuck_pending_event", 42))).toBe(JSON.stringify(a));
    expect(generateRareFailure("stuck_pending_event", 43).id).not.toBe(a.id);
  });

  it("suite: one fixture per kind with unique ids", () => {
    const suite = generateRareFailureSuite(1);
    expect(suite).toHaveLength(RARE_FAILURE_KINDS.length);
    expect(new Set(suite.map((s) => s.id)).size).toBe(suite.length);
  });

  it("failure: unknown kinds and unsafe seeds are rejected", () => {
    expect(() => generateRareFailure("nope" as RareFailureKind)).toThrow(RangeError);
    expect(() => generateRareFailure("ledger_clock_skew", 1.5)).toThrow(RangeError);
    expect(() => generateRareFailure("ledger_clock_skew", Number.NaN)).toThrow(RangeError);
  });

  it("authorization: fixtures hold only synthetic ids and a Stellar-shaped wallet", () => {
    for (const s of generateRareFailureSuite(3)) {
      expect(s.id.startsWith("rf-")).toBe(true);
      expect(String(s.state.wallet)).toMatch(/^G[A-Z2-7]{55}$/);
      expect(JSON.stringify(s)).not.toMatch(/secret|password|S[A-Z2-7]{55}/i);
    }
  });
});
