import { describe, expect, it } from "vitest";
import {
  InMemoryRepairCheckpointStore,
  InMemoryRepairDataSource,
  type RepairCheckpoint,
} from "../src/services/resumableRepairJob.js";
import { parseArgs, runOrphanRepairCommand } from "../src/scripts/orphanRepair.js";

// #1101 - bounded, resumable orphan repair (--max-batches).

const stale = new Date(Date.now() - 2 * 60 * 60 * 1000);

function seed(count: number) {
  const ds = new InMemoryRepairDataSource();
  ds.actions = Array.from({ length: count }, (_, i) => ({
    id: `a-${String(i).padStart(3, "0")}`,
    status: "submitted",
    txHash: `0x${i}`,
    updatedAt: stale,
  }));
  return ds;
}

function checkpoint(jobId: string): RepairCheckpoint {
  const now = new Date().toISOString();
  return {
    jobId,
    currentPhase: "orphaned_actions",
    cursor: null,
    dryRun: false,
    batchSize: 2,
    status: "paused",
    stats: {
      scannedCount: 0,
      repairedCount: 0,
      failedCount: 0,
      phaseBreakdown: {
        orphaned_actions: { scanned: 0, repaired: 0, failed: 0 },
        stale_pending_events: { scanned: 0, repaired: 0, failed: 0 },
        unresolved_settlements: { scanned: 0, repaired: 0, failed: 0 },
      },
    },
    errors: [],
    createdAt: now,
    updatedAt: now,
  };
}

describe("orphan repair --max-batches (#1101)", () => {
  it("parses and validates --max-batches", () => {
    expect(parseArgs(["--resume", "--job-id", "j", "--max-batches", "3"]).maxBatches).toBe(3);
    expect(() => parseArgs(["--max-batches", "0"])).toThrow(/between 1 and 10000/);
    expect(() => parseArgs(["--max-batches", "2x"])).toThrow(/between 1 and 10000/);
  });

  it("stops after the batch limit with a paused checkpoint, then a resume finishes the rest", async () => {
    const dataSource = seed(5);
    const checkpointStore = new InMemoryRepairCheckpointStore();
    await checkpointStore.save(checkpoint("job-1"));

    const first = (await runOrphanRepairCommand(
      { command: "resume", jobId: "job-1", actorRole: "operator", batchSize: 2, maxBatches: 1 },
      { dataSource, checkpointStore },
    )) as RepairCheckpoint;
    expect(first.status).toBe("paused");
    expect(first.stats.scannedCount).toBe(2);
    expect(first.cursor).toBe("a-001");
    expect(dataSource.actions.filter((a) => a.status === "orphaned")).toHaveLength(2);

    const second = (await runOrphanRepairCommand(
      { command: "resume", jobId: "job-1", actorRole: "operator" },
      { dataSource, checkpointStore },
    )) as RepairCheckpoint;
    expect(second.status).toBe("completed");
    expect(second.stats.scannedCount).toBe(5);
    expect(dataSource.actions.every((a) => a.status === "orphaned")).toBe(true);
  });

  it("authorization: a viewer cannot run a bounded resume", async () => {
    await expect(
      runOrphanRepairCommand(
        { command: "resume", jobId: "job-1", actorRole: "viewer", maxBatches: 1 },
        { dataSource: seed(1), checkpointStore: new InMemoryRepairCheckpointStore() },
      ),
    ).rejects.toThrow(/cannot start or resume/);
  });
});
