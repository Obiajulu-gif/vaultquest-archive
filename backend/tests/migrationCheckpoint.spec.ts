import { describe, expect, it } from "vitest";
import { MigrationCheckpointService } from "../src/services/migrationCheckpointService.js";

describe("MigrationCheckpointService", () => {
  const admin = { actorId: "admin-1", isAdmin: true };
  const nonAdmin = { actorId: "user-1", isAdmin: false };

  it("checkpoints progress, fails mid-run, and resumes without reprocessing", async () => {
    const svc = new MigrationCheckpointService();
    const records = [{ id: "r1" }, { id: "r2" }, { id: "r3" }];
    const processed: string[] = [];
    let shouldFail = true;

    await expect(
      svc.runWithCheckpoints(admin, "mig-1", records, async (rec) => {
        if (rec.id === "r2" && shouldFail) {
          throw new Error("transient db error");
        }
        processed.push(rec.id);
      }),
    ).rejects.toThrow("transient db error");

    const failedCp = svc.getCheckpoint(admin, "mig-1");
    expect(failedCp?.status).toBe("failed");
    expect(failedCp?.lastCursor).toBe("r1");

    shouldFail = false;
    const completedCp = await svc.runWithCheckpoints(admin, "mig-1", records, async (rec) => {
      processed.push(rec.id);
    });

    expect(completedCp.status).toBe("completed");
    expect(completedCp.processedCount).toBe(3);
    expect(processed).toEqual(["r1", "r2", "r3"]);
  });

  it("rejects unauthorized callers", async () => {
    const svc = new MigrationCheckpointService();
    await expect(
      svc.runWithCheckpoints(nonAdmin, "mig-1", [{ id: "r1" }], () => {}),
    ).rejects.toThrow(/Forbidden/);
  });
});
