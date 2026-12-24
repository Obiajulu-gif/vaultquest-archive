/**
 * Property tests for share and yield arithmetic (#1324).
 *
 * These tests use generative randomized inputs to verify algebraic invariants
 * of the two arithmetic libraries used throughout VaultQuest's financial
 * calculations:
 *
 *   - `lib/safe-amount.ts` — `proRataShare`, `toBasisPoints`, `ExactAmount`
 *   - `lib/yield-counter.js` — `yieldPerSecond`, `formatUsd`
 *
 * Property tests differ from unit tests in that they don't assert specific
 * outputs for specific inputs — they assert algebraic relationships that must
 * hold across the entire input space (or a large random sample of it).
 * This surfaces precision bugs, boundary conditions, and incorrect
 * assumptions that example-based tests miss.
 *
 * Invariants verified:
 *
 * Share arithmetic (`proRataShare`):
 *   P1. No over-distribution:  sum of all shares ≤ total
 *   P2. Part = whole → share = total  (100% share gets everything)
 *   P3. Part = 0 → share = 0  (zero share gets nothing)
 *   P4. Whole = 0 → share = 0  (guard against division by zero)
 *   P5. Monotonicity: larger part → larger or equal share
 *   P6. Scaling invariance: doubling both total and whole doubles the share
 *
 * Basis-point arithmetic (`toBasisPoints`):
 *   B1. 0 ≤ result ≤ 10 000 when 0 ≤ numerator ≤ denominator
 *   B2. numerator = denominator → result = 10 000 (100%)
 *   B3. numerator = 0 → result = 0
 *   B4. denominator = 0 → result = 0 (guard)
 *   B5. Monotonicity: larger numerator → larger or equal bps
 *
 * Yield-per-second (`yieldPerSecond`):
 *   Y1. Non-negative: result ≥ 0 for any non-negative inputs
 *   Y2. Proportional to principal: doubling principal doubles yield
 *   Y3. Proportional to APY: doubling APY doubles yield
 *   Y4. Zero inputs → 0 (guard)
 *   Y5. Annualising: yieldPerSecond(p, apy) × SECONDS_PER_YEAR ≈ p × apy/100
 */

import { describe, it, expect } from "vitest";
import {
  ExactAmount,
  proRataShare,
  toBasisPoints,
} from "../lib/safe-amount";
import { yieldPerSecond } from "../lib/yield-counter";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const SECONDS_PER_YEAR = 365 * 24 * 60 * 60;
const TRIALS = 500;

function randomBigInt(min: bigint, max: bigint): bigint {
  if (max <= min) return min;
  const range = Number(max - min);
  return min + BigInt(Math.floor(Math.random() * range));
}

function ea(raw: bigint): ExactAmount {
  return ExactAmount.fromRaw(raw);
}

// ─── proRataShare ─────────────────────────────────────────────────────────────

describe("Property tests: proRataShare (lib/safe-amount)", () => {
  it("P1 — no over-distribution: sum of all shares ≤ total", () => {
    for (let i = 0; i < TRIALS; i++) {
      const totalRaw = randomBigInt(100n, 1_000_000n);
      const wholeRaw = randomBigInt(1n, 1_000_000n);
      const total = ea(totalRaw);
      const whole = ea(wholeRaw);

      // Allocate n random parts that sum to whole.
      const n = Math.floor(Math.random() * 5) + 2;
      const parts: bigint[] = [];
      let remaining = wholeRaw;
      for (let j = 0; j < n - 1; j++) {
        const part = randomBigInt(0n, remaining / BigInt(n - j));
        parts.push(part);
        remaining -= part;
      }
      parts.push(remaining);

      const shareSum = parts.reduce(
        (acc, p) => acc + proRataShare(total, ea(p), whole).toBigInt(),
        0n
      );

      expect(shareSum).toBeLessThanOrEqual(totalRaw);
    }
  });

  it("P2 — part = whole → share = total (100% allocation)", () => {
    for (let i = 0; i < TRIALS; i++) {
      const totalRaw = randomBigInt(1n, 1_000_000n);
      const whole = randomBigInt(1n, 1_000_000n);

      const share = proRataShare(ea(totalRaw), ea(whole), ea(whole));
      expect(share.toBigInt()).toBe(totalRaw);
    }
  });

  it("P3 — part = 0 → share = 0", () => {
    for (let i = 0; i < TRIALS; i++) {
      const total = ea(randomBigInt(1n, 1_000_000n));
      const whole = ea(randomBigInt(1n, 1_000_000n));

      expect(proRataShare(total, ea(0n), whole).toBigInt()).toBe(0n);
    }
  });

  it("P4 — whole = 0 → share = 0 (division-by-zero guard)", () => {
    for (let i = 0; i < TRIALS; i++) {
      const total = ea(randomBigInt(0n, 1_000_000n));
      const part = ea(randomBigInt(0n, 1_000n));

      expect(proRataShare(total, part, ea(0n)).toBigInt()).toBe(0n);
    }
  });

  it("P5 — monotonicity: larger part → larger or equal share", () => {
    for (let i = 0; i < TRIALS; i++) {
      const totalRaw = randomBigInt(100n, 1_000_000n);
      const wholeRaw = randomBigInt(1n, 1_000_000n);
      const partA = randomBigInt(0n, wholeRaw);
      const partB = randomBigInt(partA, wholeRaw); // partB ≥ partA

      const shareA = proRataShare(ea(totalRaw), ea(partA), ea(wholeRaw));
      const shareB = proRataShare(ea(totalRaw), ea(partB), ea(wholeRaw));

      expect(shareB.toBigInt()).toBeGreaterThanOrEqual(shareA.toBigInt());
    }
  });

  it("P6 — scaling: doubling total doubles the share (integer division may differ by ≤1)", () => {
    for (let i = 0; i < TRIALS; i++) {
      const totalRaw = randomBigInt(10n, 500_000n);
      const wholeRaw = randomBigInt(1n, 1_000_000n);
      const partRaw = randomBigInt(0n, wholeRaw);

      const shareOne = proRataShare(ea(totalRaw), ea(partRaw), ea(wholeRaw));
      const shareTwo = proRataShare(ea(totalRaw * 2n), ea(partRaw), ea(wholeRaw));

      // Integer division means 2× share can be ±1 of 2 × share.
      const diff = shareTwo.toBigInt() - shareOne.toBigInt() * 2n;
      expect(diff >= -1n && diff <= 1n).toBe(true);
    }
  });
});

// ─── toBasisPoints ────────────────────────────────────────────────────────────

describe("Property tests: toBasisPoints (lib/safe-amount)", () => {
  it("B1 — result ∈ [0, 10 000] when numerator ≤ denominator", () => {
    for (let i = 0; i < TRIALS; i++) {
      const denom = randomBigInt(1n, 1_000_000n);
      const num = randomBigInt(0n, denom);

      const bps = toBasisPoints(ea(num), ea(denom));
      expect(bps).toBeGreaterThanOrEqual(0);
      expect(bps).toBeLessThanOrEqual(10_000);
    }
  });

  it("B2 — numerator = denominator → 10 000 bps (100%)", () => {
    for (let i = 0; i < TRIALS; i++) {
      const v = randomBigInt(1n, 1_000_000n);
      expect(toBasisPoints(ea(v), ea(v))).toBe(10_000);
    }
  });

  it("B3 — numerator = 0 → 0 bps", () => {
    for (let i = 0; i < TRIALS; i++) {
      const denom = randomBigInt(1n, 1_000_000n);
      expect(toBasisPoints(ea(0n), ea(denom))).toBe(0);
    }
  });

  it("B4 — denominator = 0 → 0 bps (division-by-zero guard)", () => {
    for (let i = 0; i < TRIALS; i++) {
      const num = ea(randomBigInt(0n, 1_000n));
      expect(toBasisPoints(num, ea(0n))).toBe(0);
    }
  });

  it("B5 — monotonicity: larger numerator → larger or equal bps", () => {
    for (let i = 0; i < TRIALS; i++) {
      const denom = randomBigInt(1n, 1_000_000n);
      const numA = randomBigInt(0n, denom);
      const numB = randomBigInt(numA, denom); // numB ≥ numA

      const bpsA = toBasisPoints(ea(numA), ea(denom));
      const bpsB = toBasisPoints(ea(numB), ea(denom));

      expect(bpsB).toBeGreaterThanOrEqual(bpsA);
    }
  });
});

// ─── yieldPerSecond ───────────────────────────────────────────────────────────

describe("Property tests: yieldPerSecond (lib/yield-counter)", () => {
  it("Y1 — non-negative for all non-negative inputs", () => {
    for (let i = 0; i < TRIALS; i++) {
      const principal = Math.random() * 1_000_000;
      const apy = Math.random() * 100;

      expect(yieldPerSecond(principal, apy)).toBeGreaterThanOrEqual(0);
    }
  });

  it("Y2 — proportional to principal: doubling principal doubles yield", () => {
    for (let i = 0; i < TRIALS; i++) {
      const principal = Math.random() * 100_000 + 1;
      const apy = Math.random() * 50 + 0.1;

      const y1 = yieldPerSecond(principal, apy);
      const y2 = yieldPerSecond(principal * 2, apy);

      // Floating-point: allow relative tolerance of 1e-10.
      expect(y2 / y1).toBeCloseTo(2, 9);
    }
  });

  it("Y3 — proportional to APY: doubling APY doubles yield", () => {
    for (let i = 0; i < TRIALS; i++) {
      const principal = Math.random() * 100_000 + 1;
      const apy = Math.random() * 25 + 0.1;

      const y1 = yieldPerSecond(principal, apy);
      const y2 = yieldPerSecond(principal, apy * 2);

      expect(y2 / y1).toBeCloseTo(2, 9);
    }
  });

  it("Y4 — zero principal or zero APY → 0", () => {
    for (let i = 0; i < TRIALS; i++) {
      const apy = Math.random() * 50 + 1;
      const principal = Math.random() * 50_000 + 1;

      expect(yieldPerSecond(0, apy)).toBe(0);
      expect(yieldPerSecond(principal, 0)).toBe(0);
      expect(yieldPerSecond(0, 0)).toBe(0);
    }
  });

  it("Y5 — annualising: yieldPerSecond × SECONDS_PER_YEAR ≈ principal × apy/100", () => {
    for (let i = 0; i < TRIALS; i++) {
      const principal = Math.random() * 100_000 + 100;
      const apy = Math.random() * 20 + 0.5;

      const perSecond = yieldPerSecond(principal, apy);
      const annualised = perSecond * SECONDS_PER_YEAR;
      const expected = principal * (apy / 100);

      // Allow 1 part-per-million relative error (floating-point rounding only).
      expect(Math.abs(annualised - expected) / expected).toBeLessThan(1e-6);
    }
  });
});
