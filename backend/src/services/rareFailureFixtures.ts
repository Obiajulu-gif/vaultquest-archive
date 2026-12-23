/**
 * Rare-failure fixture generators (#1235).
 *
 * Produces deterministic `RepairScenario` fixtures for failures that are too
 * rare to hit by chance in tests: a settlement confirmed twice, a pending event
 * that never resolves, an action whose on-chain tx vanished, and clock skew
 * between ledger and indexer. The same `(kind, seed)` always yields the same
 * fixture, so a failing test can be replayed exactly.
 *
 * Paths:
 *  - normal: `generateRareFailure` returns a valid scenario for each kind.
 *  - failure: unknown kinds and non-integer seeds throw before generating.
 *  - retry: generation is pure, so calling it again is safe and identical.
 *  - authorization: fixtures use synthetic ids (`rf-...`) and a `G...` wallet
 *    derived from the seed; no real account, key or secret appears in them.
 *
 * Edge cases and recovery:
 *  - Seeds are folded to uint32, so `seed` and `seed + 2**32` collide on purpose.
 *  - Fixtures only describe state; nothing writes to a database, so removing
 *    this module is the whole rollback.
 */
import { createHash } from "node:crypto";
import { validateRepairScenario, type RepairScenario } from "./repairScenarioFixtures.js";

export const RARE_FAILURE_KINDS = [
  "double_confirmed_settlement",
  "stuck_pending_event",
  "vanished_onchain_tx",
  "ledger_clock_skew",
] as const;
export type RareFailureKind = (typeof RARE_FAILURE_KINDS)[number];

function foldSeed(seed: number): number {
  if (!Number.isSafeInteger(seed)) throw new RangeError("seed must be a safe integer");
  return Number(BigInt.asUintN(32, BigInt(seed)));
}

function digest(kind: string, seed: number): string {
  return createHash("sha256").update(`${kind}:${seed}`).digest("hex");
}

function walletFor(hex: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let out = "G";
  for (const ch of hex) {
    out += alphabet[parseInt(ch, 16) % alphabet.length];
    if (out.length === 56) break;
  }
  return out.padEnd(56, "A");
}

export function generateRareFailure(kind: RareFailureKind, seed = 0): RepairScenario {
  if (!(RARE_FAILURE_KINDS as readonly string[]).includes(kind)) {
    throw new RangeError(`unknown rare failure kind: ${String(kind)}`);
  }
  const s = foldSeed(seed);
  const hex = digest(kind, s);
  const id = `rf-${kind}-${hex.slice(0, 8)}`;
  const wallet = walletFor(hex + hex);
  const amount = (parseInt(hex.slice(8, 14), 16) % 10_000) + 1;

  const base = { id, recordType: "action", state: { wallet, amount } };
  let scenario: RepairScenario;
  switch (kind) {
    case "double_confirmed_settlement":
      scenario = {
        ...base,
        recordType: "settlement",
        driftType: "duplicate_confirmation",
        state: { ...base.state, confirmations: 2, txHash: hex.slice(0, 64) },
        repair: {
          action: "quarantine",
          operatorSteps: ["Freeze the duplicate row", "Verify one on-chain tx", "Delete the extra confirmation"],
        },
      };
      break;
    case "stuck_pending_event":
      scenario = {
        ...base,
        recordType: "event",
        driftType: "stale_pending",
        state: { ...base.state, status: "PENDING", ageHours: 72 + (s % 48) },
        repair: { action: "update", operatorSteps: ["Re-query the ledger for the event", "Mark resolved or failed"] },
      };
      break;
    case "vanished_onchain_tx":
      scenario = {
        ...base,
        driftType: "missing_onchain_tx",
        state: { ...base.state, status: "SUBMITTED", txHash: hex.slice(0, 64), foundOnChain: false },
        repair: { action: "quarantine", operatorSteps: ["Confirm the tx is absent after the retention window", "Fail the action"] },
      };
      break;
    case "ledger_clock_skew":
      scenario = {
        ...base,
        recordType: "event",
        driftType: "clock_skew",
        state: { ...base.state, skewSeconds: 30 + (s % 600) },
        repair: { action: "update", operatorSteps: ["Resync the indexer clock", "Recompute event ordering"] },
      };
      break;
  }
  if (!validateRepairScenario(scenario)) throw new Error(`generated invalid fixture for ${kind}`);
  return scenario;
}

/** One fixture per kind for a seed, in a stable order. */
export function generateRareFailureSuite(seed = 0): RepairScenario[] {
  return RARE_FAILURE_KINDS.map((kind) => generateRareFailure(kind, seed));
}
