import { describe, it, expect } from "vitest";
import { ArchiveDryRunService, type ArchiveDataSource } from "./archiveDryRun.js";

class FakeArchiveDataSource implements ArchiveDataSource {
  constructor(public count: number = 15) {}
  async countMatchingRecords(_vaultAddress: string): Promise<number> {
    return this.count;
  }
}

describe("ArchiveDryRunService — Operator dry-run for destructive maintenance jobs (#1087)", () => {
  const operator = { id: "op-1", role: "OPERATOR" as const, authorized: true };
  const unauthorizedUser = { id: "user-1", role: "USER" as const, authorized: false };

  it("normal path: simulates successful dry-run with correct record count", async () => {
    const svc = new ArchiveDryRunService(new FakeArchiveDataSource(42));
    const report = await svc.simulate(operator, {
      jobId: "job-100",
      targetVaultAddress: "GVAULT...",
      dryRun: true,
    });

    expect(report.authorized).toBe(true);
    expect(report.status).toBe("simulated_success");
    expect(report.affectedCount).toBe(42);
    expect(report.attempts[0].resultCode).toBe("tx_success");
    expect(report.rollbackRequired).toBe(false);
  });

  it("authorization path: blocks unprivileged users or unauthorized actors", async () => {
    const svc = new ArchiveDryRunService(new FakeArchiveDataSource(10));
    const report = await svc.simulate(unauthorizedUser, {
      jobId: "job-101",
      targetVaultAddress: "GVAULT...",
      dryRun: true,
    });

    expect(report.authorized).toBe(false);
    expect(report.status).toBe("unauthorized");
    expect(report.attempts[0].resultCode).toBe("tx_bad_auth");
    expect(report.message).toContain("unauthorized");
  });

  it("failure path: handles edge case where zero records match target vault", async () => {
    const svc = new ArchiveDryRunService(new FakeArchiveDataSource(0));
    const report = await svc.simulate(operator, {
      jobId: "job-102",
      targetVaultAddress: "GVAULT_EMPTY",
      dryRun: true,
    });

    expect(report.status).toBe("failed");
    expect(report.affectedCount).toBe(0);
    expect(report.attempts[0].resultCode).toBe("tx_failed_no_records");
  });

  it("retry path: detects transient rpc failure and recommends retry recovery action", async () => {
    const svc = new ArchiveDryRunService({
      async countMatchingRecords() {
        return -1; // simulate transport/rpc error signal
      },
    });
    const report = await svc.simulate(operator, {
      jobId: "job-103",
      targetVaultAddress: "GVAULT...",
      dryRun: true,
    });

    expect(report.status).toBe("retry_required");
    expect(report.attempts[0].retryable).toBe(true);
    expect(report.attempts[0].recoveryAction).toBe("resend");
  });
});
