import { describe, expect, it } from "vitest";
import {
  PolicySimulationAuthorizationError,
  PolicySimulationService,
  PolicySimulationValidationError,
  type SimulationCandidateRecord,
} from "../src/services/policySimulationService.js";

describe("PolicySimulationService (#1232)", () => {
  const maintainer = { id: "maint-1", role: "maintainer" as const };
  const user = { id: "user-1", role: "user" as const };

  it("normal path: previews affected records, wallets, risk level, and rollback constraints without mutating", async () => {
    const svc = new PolicySimulationService();
    const candidates: SimulationCandidateRecord[] = [
      { id: "rec-ok", walletAddress: "GAAA", input: { rule: "deposit", amount: 50 } },
      { id: "rec-hit-1", walletAddress: "GAAA", input: { rule: "deposit", amount: 800 } },
      { id: "rec-hit-2", walletAddress: "GBBB", input: { rule: "withdrawal", amount: 600 } },
    ];

    const report = await svc.simulate(
      maintainer,
      { fetchCandidates: async () => candidates },
      {
        baselineOverrides: { maximumDeposit: 1000, maximumWithdrawal: 1000 },
        proposedOverrides: { maximumDeposit: 500, maximumWithdrawal: 400 },
      },
    );

    expect(report.readOnlyVerified).toBe(true);
    expect(report.totalEvaluated).toBe(3);
    expect(report.totalAffected).toBe(2);
    expect(report.affectedWalletCount).toBe(2);
    expect(report.riskLevel).toBe("LOW");
    expect(report.affectedRecords.map((r) => r.id)).toEqual(["rec-hit-1", "rec-hit-2"]);
    expect(report.rollbackConstraints.length).toBeGreaterThanOrEqual(2);
  });

  it("failure path: rejects invalid limits and candidate overflows", async () => {
    const svc = new PolicySimulationService();
    await expect(
      svc.simulate(maintainer, { fetchCandidates: async () => [] }, { limit: 0 }),
    ).rejects.toThrow(PolicySimulationValidationError);

    await expect(
      svc.simulate(
        maintainer,
        {
          fetchCandidates: async () => [
            { id: "r1", input: { rule: "deposit", amount: 10 } },
            { id: "r2", input: { rule: "deposit", amount: 20 } },
          ],
        },
        { limit: 1 },
      ),
    ).rejects.toThrow(PolicySimulationValidationError);
  });

  it("retry path: retries transient candidate fetch errors and caches idempotencyKey", async () => {
    const svc = new PolicySimulationService();
    let reads = 0;

    const first = await svc.simulate(
      maintainer,
      {
        fetchCandidates: async () => {
          reads += 1;
          if (reads < 2) throw new Error("read_replica_lag");
          return [{ id: "r1", walletAddress: "GAAA", input: { rule: "deposit", amount: 900 } }];
        },
      },
      {
        baselineOverrides: { maximumDeposit: 1000 },
        proposedOverrides: { maximumDeposit: 500 },
        idempotencyKey: "sim-1",
        maxAttempts: 3,
      },
    );

    const retry = await svc.simulate(
      maintainer,
      { fetchCandidates: async () => [] },
      { idempotencyKey: "sim-1" },
    );

    expect(reads).toBe(2);
    expect(first.alreadyProcessed).toBe(false);
    expect(retry.alreadyProcessed).toBe(true);
    expect(retry.totalAffected).toBe(1);
  });

  it("authorization path: blocks non-maintainers from running policy simulations", async () => {
    const svc = new PolicySimulationService();
    await expect(
      svc.simulate(user, { fetchCandidates: async () => [] }),
    ).rejects.toThrow(PolicySimulationAuthorizationError);
  });
});
