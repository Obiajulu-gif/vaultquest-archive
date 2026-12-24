import { describe, expect, it } from "vitest";
import { ProjectionReconciliationAuthorizationError } from "../src/services/projectionReconciliation.js";
import {
  ProjectionReconciliationReporter,
  renderReportMarkdown,
} from "../src/services/projectionReconciliationReport.js";

const T = "2026-01-01T00:00:00Z";
const op = { id: "op-1", role: "OPERATOR" as const };
const admin = { id: "admin-1", role: "ADMIN" as const };
const user = { id: "user-1", role: "USER" as const };
const fixedNow = () => new Date("2026-12-18T12:00:00Z");

function fixture() {
  const sources = [
    { key: "pool:1", version: 2, checksum: "a2", updatedAt: T, payload: {} },
    { key: "pool:2", version: 3, checksum: "b3", updatedAt: T, payload: {} },
    { key: "pool:3", version: 1, checksum: "c1", updatedAt: T, payload: {} },
    { key: "pool:4", version: 1, checksum: "d1", updatedAt: T, payload: {} },
  ];
  const cache = new Map(
    [
      { key: "pool:1", version: 1, checksum: "a1", updatedAt: T }, // stale
      { key: "pool:2", version: 3, checksum: "zz", updatedAt: T }, // value mismatch
      { key: "pool:4", version: 1, checksum: "d1", updatedAt: T }, // in sync
      { key: "pool:orphan", version: 7, checksum: "o7", updatedAt: T }, // orphan
    ].map((r) => [r.key, r]),
  );
  return { sources, cache };
}

function portsFor(f: ReturnType<typeof fixture>, failKeys: Record<string, number> = {}) {
  const calls: string[] = [];
  return {
    calls,
    ports: {
      listSource: async () => f.sources,
      listCached: async () => [...f.cache.values()],
      upsertCached: async (r: (typeof f.sources)[number]) => {
        calls.push(`upsert:${r.key}`);
        if ((failKeys[r.key] ?? 0) > 0) {
          failKeys[r.key] -= 1;
          throw new Error(`write failed for ${r.key}`);
        }
        f.cache.set(r.key, { key: r.key, version: r.version, checksum: r.checksum, updatedAt: r.updatedAt });
      },
      deleteCached: async (k: string) => {
        calls.push(`delete:${k}`);
        f.cache.delete(k);
      },
    },
  };
}

describe("ProjectionReconciliationReporter (#1278)", () => {
  it("normal path: dry-run report summarises drift by kind without writing", async () => {
    const f = fixture();
    const { ports, calls } = portsFor(f);
    const report = await new ProjectionReconciliationReporter().generate(op, ports, {
      projection: "pool_summary",
      now: fixedNow,
    });

    expect(calls).toEqual([]);
    expect(report.dryRun).toBe(true);
    expect(report.byKind).toEqual({
      MISSING_PROJECTION: 1,
      STALE_PROJECTION: 1,
      VALUE_MISMATCH: 1,
      ORPHANED_PROJECTION: 1,
    });
    expect(report.totals).toMatchObject({ sourceRecords: 4, cachedRecords: 4, mismatches: 4, repaired: 0 });
    expect(report.health).toBe("CRITICAL"); // 4 of 5 keys drifted, well past 10%
    expect(report.entries.every((e) => e.repairStatus === "NOT_ATTEMPTED")).toBe(true);
    expect(report.rollbackPlan).toEqual([]);
    expect(report.generatedAt).toBe("2026-12-18T12:00:00.000Z");
  });

  it("normal path: a clean projection is HEALTHY", async () => {
    const sources = [{ key: "k", version: 1, checksum: "x", updatedAt: T, payload: {} }];
    const report = await new ProjectionReconciliationReporter().generate(
      op,
      { listSource: async () => sources, listCached: async () => [{ key: "k", version: 1, checksum: "x", updatedAt: T }] },
      { projection: "p" },
    );
    expect(report.health).toBe("HEALTHY");
    expect(report.totals.driftRatio).toBe(0);
  });

  it("small drift under the threshold is DRIFTED, not CRITICAL", async () => {
    const sources = Array.from({ length: 20 }, (_, i) => ({
      key: `k${i}`, version: 1, checksum: "x", updatedAt: T, payload: {},
    }));
    const cached = sources.slice(1).map(({ payload: _p, ...r }) => r);
    const report = await new ProjectionReconciliationReporter().generate(
      op,
      { listSource: async () => sources, listCached: async () => cached },
      { projection: "p" },
    );
    expect(report.totals.driftRatio).toBe(0.05);
    expect(report.health).toBe("DRIFTED");
  });

  it("repair path: applies repairs and records a rollback plan from the pre-repair cache", async () => {
    const f = fixture();
    const { ports } = portsFor(f);
    const report = await new ProjectionReconciliationReporter().generate(admin, ports, {
      projection: "pool_summary",
      dryRun: false,
    });
    expect(report.totals.repaired).toBe(4);
    expect(report.totals.repairFailures).toBe(0);
    expect(report.rollbackPlan).toEqual([
      { key: "pool:1", action: "RESTORE", previous: { key: "pool:1", version: 1, checksum: "a1", updatedAt: T } },
      { key: "pool:2", action: "RESTORE", previous: { key: "pool:2", version: 3, checksum: "zz", updatedAt: T } },
      { key: "pool:3", action: "DELETE" },
      { key: "pool:orphan", action: "RESTORE", previous: { key: "pool:orphan", version: 7, checksum: "o7", updatedAt: T } },
    ]);
  });

  it("retry path: a transient write failure is retried and succeeds", async () => {
    const f = fixture();
    const { ports, calls } = portsFor(f, { "pool:1": 2 });
    const report = await new ProjectionReconciliationReporter().generate(admin, ports, {
      projection: "pool_summary",
      dryRun: false,
      maxRepairAttempts: 3,
    });
    const entry = report.entries.find((e) => e.key === "pool:1")!;
    expect(entry.repairStatus).toBe("REPAIRED");
    expect(entry.repairAttempts).toBe(3);
    expect(calls.filter((c) => c === "upsert:pool:1")).toHaveLength(3);
  });

  it("failure path: a persistent write failure is reported, the run continues, and health is CRITICAL", async () => {
    const f = fixture();
    const { ports } = portsFor(f, { "pool:2": 99 });
    const report = await new ProjectionReconciliationReporter().generate(admin, ports, {
      projection: "pool_summary",
      dryRun: false,
      maxRepairAttempts: 2,
      criticalDriftRatio: 1, // isolate the repair-failure rule
    });
    const failed = report.entries.find((e) => e.key === "pool:2")!;
    expect(failed).toMatchObject({ repairStatus: "FAILED", repairAttempts: 2, repairError: "write failed for pool:2" });
    expect(report.totals.repaired).toBe(3);
    expect(report.totals.repairFailures).toBe(1);
    expect(report.health).toBe("CRITICAL");
    // A failed write must not appear in the rollback plan: there is nothing to undo.
    expect(report.rollbackPlan.map((s) => s.key)).not.toContain("pool:2");
  });

  it("failure path: read errors are retried, then surface", async () => {
    let n = 0;
    const reporter = new ProjectionReconciliationReporter();
    const ok = await reporter.generate(
      op,
      {
        listSource: async () => {
          n += 1;
          if (n < 2) throw new Error("db timeout");
          return [];
        },
        listCached: async () => [],
      },
      { projection: "p", maxReadAttempts: 3 },
    );
    expect(ok.health).toBe("HEALTHY");

    await expect(
      reporter.generate(
        op,
        { listSource: async () => { throw new Error("db down"); }, listCached: async () => [] },
        { projection: "p", maxReadAttempts: 2 },
      ),
    ).rejects.toThrow("db down");
  });

  it("idempotency: the same key returns the stored report without re-running repairs", async () => {
    const f = fixture();
    const { ports, calls } = portsFor(f);
    const reporter = new ProjectionReconciliationReporter();
    const first = await reporter.generate(admin, ports, { projection: "p", dryRun: false, idempotencyKey: "run-1" });
    const writes = calls.length;
    const second = await reporter.generate(admin, ports, { projection: "p", dryRun: false, idempotencyKey: "run-1" });
    expect(second.alreadyProcessed).toBe(true);
    expect(second.reportId).toBe(first.reportId);
    expect(calls.length).toBe(writes);
  });

  it("rollback: restores the cache to its pre-repair state", async () => {
    const f = fixture();
    const before = new Map(f.cache);
    const { ports } = portsFor(f);
    const reporter = new ProjectionReconciliationReporter();
    const report = await reporter.generate(admin, ports, { projection: "p", dryRun: false });

    const result = await reporter.rollback(admin, report, {
      restoreCached: async (r) => void f.cache.set(r.key, r),
      deleteCached: async (k) => void f.cache.delete(k),
    });
    expect(result.failed).toEqual([]);
    expect(result.rolledBack).toHaveLength(4);
    expect(new Map([...f.cache].sort())).toEqual(new Map([...before].sort()));
  });

  it("rollback: reports per-key failures so only those need a retry", async () => {
    const f = fixture();
    const { ports } = portsFor(f);
    const reporter = new ProjectionReconciliationReporter();
    const report = await reporter.generate(admin, ports, { projection: "p", dryRun: false });
    const result = await reporter.rollback(admin, report, {
      restoreCached: async (r) => {
        if (r.key === "pool:1") throw new Error("locked");
      },
      deleteCached: async () => {},
    });
    expect(result.failed).toEqual([{ key: "pool:1", error: "locked" }]);
    expect(result.rolledBack).toHaveLength(3);
  });

  it("authorization: users cannot generate, operators cannot repair or roll back", async () => {
    const f = fixture();
    const { ports, calls } = portsFor(f);
    const reporter = new ProjectionReconciliationReporter();
    await expect(reporter.generate(user, ports, { projection: "p" })).rejects.toBeInstanceOf(
      ProjectionReconciliationAuthorizationError,
    );
    await expect(reporter.generate(op, ports, { projection: "p", dryRun: false })).rejects.toBeInstanceOf(
      ProjectionReconciliationAuthorizationError,
    );
    const report = await reporter.generate(admin, ports, { projection: "p", dryRun: false });
    await expect(
      reporter.rollback(op, report, { restoreCached: async () => {}, deleteCached: async () => {} }),
    ).rejects.toBeInstanceOf(ProjectionReconciliationAuthorizationError);
    expect(calls.filter((c) => c.startsWith("upsert") || c.startsWith("delete"))).toHaveLength(4);
  });

  it("rejects a missing projection name", async () => {
    await expect(
      new ProjectionReconciliationReporter().generate(
        op,
        { listSource: async () => [], listCached: async () => [] },
        { projection: " " },
      ),
    ).rejects.toThrow("projection name is required");
  });

  it("renders a markdown summary and escapes pipe characters in errors", async () => {
    const f = fixture();
    const { ports } = portsFor(f, { "pool:3": 99 });
    ports.upsertCached = async (r) => {
      if (r.key === "pool:3") throw new Error("a|b");
    };
    const report = await new ProjectionReconciliationReporter().generate(admin, ports, {
      projection: "pool_summary",
      dryRun: false,
      maxRepairAttempts: 1,
      now: fixedNow,
    });
    const md = renderReportMarkdown(report);
    expect(md).toContain("# Projection reconciliation: pool_summary");
    expect(md).toContain("Health: **CRITICAL**");
    expect(md).toContain("| pool:3 | MISSING_PROJECTION | 1 | - | FAILED | a\\|b |");
    expect(md).toContain("Rollback plan:");
  });
});
