import { describe, expect, it } from "vitest";
import type { RepairCheckpoint } from "../src/services/resumableRepairJob.js";
import { inspectCheckpoint, planResume } from "../src/services/repairCheckpointIntegrity.js";

// #1214 - resumable repair tooling with checkpoints.

const now = new Date("2026-12-17T12:00:00.000Z");

function checkpoint(overrides: Partial<RepairCheckpoint> = {}): RepairCheckpoint {
  return {
    jobId: "job-1",
    currentPhase: "orphaned_actions",
    cursor: "a-010",
    dryRun: false,
    batchSize: 50,
    status: "paused",
    stats: {
      scannedCount: 10,
      repairedCount: 8,
      failedCount: 2,
      phaseBreakdown: {
        orphaned_actions: { scanned: 10, repaired: 8, failed: 2 },
        stale_pending_events: { scanned: 0, repaired: 0, failed: 0 },
        unresolved_settlements: { scanned: 0, repaired: 0, failed: 0 },
      },
    },
    errors: [],
    createdAt: "2026-12-17T10:00:00.000Z",
    updatedAt: "2026-12-17T10:30:00.000Z",
    ...overrides,
  };
}

describe("repair checkpoint integrity (#1214)", () => {
  it("normal: a consistent paused checkpoint can be resumed", () => {
    expect(inspectCheckpoint(checkpoint())).toEqual([]);
    expect(planResume(checkpoint(), { role: "operator", now }).action).toBe("resume");
  });

  it("failure: inconsistent stats are refused with every issue listed", () => {
    const bad = checkpoint({
      currentPhase: "nope" as never,
      stats: { ...checkpoint().stats, scannedCount: 3, repairedCount: 5 },
    });
    const codes = inspectCheckpoint(bad).map((i) => i.code);
    expect(codes).toEqual(expect.arrayContaining(["UNKNOWN_PHASE", "OUTCOMES_EXCEED_SCANNED", "BREAKDOWN_MISMATCH"]));
    const plan = planResume(bad, { role: "admin", now });
    expect(plan.action).toBe("refuse");
    expect(plan.issues.length).toBeGreaterThanOrEqual(3);
  });

  it("failure: bad timestamps and a completed job without completedAt are flagged", () => {
    expect(inspectCheckpoint(checkpoint({ updatedAt: "garbage" })).map((i) => i.code)).toContain("BAD_TIMESTAMP");
    expect(inspectCheckpoint(checkpoint({ status: "completed" })).map((i) => i.code)).toContain("STATUS_CONFLICT");
  });

  it("retry: completed and cancelled jobs are a no-op", () => {
    expect(planResume(checkpoint({ status: "completed" }), { role: "admin", now }).action).toBe("noop");
    expect(planResume(checkpoint({ status: "cancelled" }), { role: "admin", now }).action).toBe("noop");
  });

  it("a recently updated running checkpoint is a live worker; a stale one is adopted", () => {
    const fresh = checkpoint({ status: "running", updatedAt: "2026-12-17T11:55:00.000Z" });
    expect(planResume(fresh, { role: "admin", now }).action).toBe("refuse");
    const stale = checkpoint({ status: "running", updatedAt: "2026-12-17T10:00:00.000Z" });
    expect(planResume(stale, { role: "admin", now }).action).toBe("resume");
    expect(planResume(fresh, { role: "admin", now, staleAfterMs: 60_000 }).action).toBe("resume");
  });

  it("authorization: only admin and operator can plan a resume", () => {
    for (const role of ["auditor", "viewer", "user"]) {
      const plan = planResume(checkpoint(), { role, now });
      expect(plan.action).toBe("refuse");
      expect(plan.reason).toContain(role);
    }
  });
});
