import { describe, expect, it } from "vitest";
import { executeReleaseRollback, type ReleaseState } from "../src/lib/releaseRollbackSmoke";

describe("release rollback smoke tests", () => {
  const released: ReleaseState = {
    releaseId: "rel-1",
    version: "1.2.0",
    status: "released",
    attempts: 0,
  };

  it("rolls back a released version on normal path", () => {
    const next = executeReleaseRollback(released, "admin");
    expect(next.status).toBe("rolled_back");
    expect(next.attempts).toBe(1);
  });

  it("handles transient failure and succeeds on retry", () => {
    const failed = executeReleaseRollback(released, "operator", true);
    expect(failed.status).toBe("released");
    expect(failed.lastError).toBe("Transient rollback timeout");

    const retried = executeReleaseRollback(failed, "operator", false);
    expect(retried.status).toBe("rolled_back");
    expect(retried.lastError).toBeUndefined();
  });

  it("rejects unauthorized rollback and non-released states", () => {
    expect(() => executeReleaseRollback(released, "viewer")).toThrow(/Unauthorized/);
    expect(() =>
      executeReleaseRollback({ ...released, status: "pending" }, "admin"),
    ).toThrow(/Invalid rollback state/);
  });
});
