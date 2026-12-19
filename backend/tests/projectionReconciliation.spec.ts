import { describe, expect, it } from "vitest";
import {
  ProjectionReconciliationAuthorizationError,
  ProjectionReconciliationService,
  ProjectionReconciliationValidationError,
} from "../src/services/projectionReconciliation.js";

describe("ProjectionReconciliationService (#1034)", () => {
  const op = { id: "op-1", role: "OPERATOR" as const };
  const user = { id: "user-1", role: "USER" as const };

  it("normal path: detects missing, stale, mismatched, and orphaned projections and repairs when dryRun=false", async () => {
    const svc = new ProjectionReconciliationService();
    const upserted: string[] = [];
    const deleted: string[] = [];

    const sources = [
      { key: "pool:1", version: 2, checksum: "abc", updatedAt: "2026-01-01T00:00:00Z", payload: {} },
      { key: "pool:2", version: 3, checksum: "def", updatedAt: "2026-01-01T00:00:00Z", payload: {} },
      { key: "pool:3", version: 1, checksum: "ghi", updatedAt: "2026-01-01T00:00:00Z", payload: {} },
    ];
    const cached = [
      { key: "pool:1", version: 1, checksum: "old", updatedAt: "2026-01-01T00:00:00Z" },
      { key: "pool:2", version: 3, checksum: "wrong", updatedAt: "2026-01-01T00:00:00Z" },
      { key: "pool:orphan", version: 1, checksum: "zzz", updatedAt: "2026-01-01T00:00:00Z" },
    ];

    const dry = await svc.reconcile(
      op,
      { listSource: async () => sources, listCached: async () => cached },
      { dryRun: true },
    );
    expect(dry.mismatchCount).toBe(4);
    expect(dry.repairedCount).toBe(0);

    const applied = await svc.reconcile(
      op,
      {
        listSource: async () => sources,
        listCached: async () => cached,
        upsertCached: async (r) => {
          upserted.push(r.key);
        },
        deleteCached: async (k) => {
          deleted.push(k);
        },
      },
      { dryRun: false },
    );
    expect(applied.repairedCount).toBe(4);
    expect(upserted).toEqual(["pool:1", "pool:2", "pool:3"]);
    expect(deleted).toEqual(["pool:orphan"]);
  });

  it("failure path: rejects invalid empty keys", async () => {
    const svc = new ProjectionReconciliationService();
    await expect(
      svc.reconcile(op, {
        listSource: async () => [{ key: "", version: 1, checksum: "x", updatedAt: "2026-01-01T00:00:00Z", payload: {} }],
        listCached: async () => [],
      }),
    ).rejects.toThrow(ProjectionReconciliationValidationError);
  });

  it("retry path: retries transient read errors and deduplicates by idempotencyKey", async () => {
    const svc = new ProjectionReconciliationService();
    let reads = 0;
    const r1 = await svc.reconcile(
      op,
      {
        listSource: async () => {
          reads += 1;
          if (reads < 2) throw new Error("cache timeout");
          return [];
        },
        listCached: async () => [],
      },
      { idempotencyKey: "rec-1", maxAttempts: 3 },
    );
    const r2 = await svc.reconcile(
      op,
      { listSource: async () => [], listCached: async () => [] },
      { idempotencyKey: "rec-1" },
    );
    expect(reads).toBe(2);
    expect(r1.alreadyProcessed).toBe(false);
    expect(r2.alreadyProcessed).toBe(true);
  });

  it("authorization path: rejects unprivileged users", async () => {
    const svc = new ProjectionReconciliationService();
    await expect(
      svc.reconcile(user, { listSource: async () => [], listCached: async () => [] }),
    ).rejects.toThrow(ProjectionReconciliationAuthorizationError);
  });
});
