import { describe, expect, it } from "vitest";
import {
  RetentionEnforcementVerifier,
  RetentionVerificationAuthorizationError,
  RetentionVerificationValidationError,
} from "../src/services/retentionEnforcementVerifier.js";

describe("RetentionEnforcementVerifier (#1231)", () => {
  const maintainer = { id: "maint-1", role: "maintainer" as const };
  const user = { id: "user-1", role: "user" as const };
  const now = new Date("2026-06-01T00:00:00.000Z");
  const dayMs = 24 * 60 * 60 * 1000;

  it("normal path: confirms compliance when expired unheld records are purged and held/active records are preserved", async () => {
    const verifier = new RetentionEnforcementVerifier();
    const report = await verifier.verify(
      maintainer,
      {
        fetchRecords: async () => [
          {
            recordType: "action",
            recordId: "r-expired-purged",
            createdAt: new Date(now.getTime() - 40 * dayMs),
            ttlMs: 30 * dayMs,
            purgedOrRedacted: true,
          },
          {
            recordType: "action",
            recordId: "r-expired-held",
            createdAt: new Date(now.getTime() - 40 * dayMs),
            ttlMs: 30 * dayMs,
            purgedOrRedacted: false,
          },
          {
            recordType: "action",
            recordId: "r-active",
            createdAt: new Date(now.getTime() - 5 * dayMs),
            ttlMs: 30 * dayMs,
            purgedOrRedacted: false,
          },
        ],
        isHeld: async (_type, id) => id === "r-expired-held",
      },
      { now },
    );

    expect(report.compliant).toBe(true);
    expect(report.rollbackRequired).toBe(false);
    expect(report.violationCount).toBe(0);
  });

  it("failure & rollback path: detects residual expired, held-record purge, premature purge, and invalid inputs", async () => {
    const verifier = new RetentionEnforcementVerifier();
    const report = await verifier.verify(
      maintainer,
      {
        fetchRecords: async () => [
          {
            recordType: "action",
            recordId: "v-residual",
            createdAt: new Date(now.getTime() - 40 * dayMs),
            ttlMs: 30 * dayMs,
            purgedOrRedacted: false,
          },
          {
            recordType: "action",
            recordId: "v-held-purged",
            createdAt: new Date(now.getTime() - 40 * dayMs),
            ttlMs: 30 * dayMs,
            purgedOrRedacted: true,
          },
          {
            recordType: "action",
            recordId: "v-premature",
            createdAt: new Date(now.getTime() - 2 * dayMs),
            ttlMs: 30 * dayMs,
            purgedOrRedacted: true,
          },
        ],
        isHeld: async (_t, id) => id === "v-held-purged",
      },
      { now },
    );

    expect(report.compliant).toBe(false);
    expect(report.violationCount).toBe(3);
    expect(report.rollbackRequired).toBe(true);

    await expect(
      verifier.verify(maintainer, {
        fetchRecords: async () => [
          { recordType: "action", recordId: "", createdAt: now, ttlMs: -1, purgedOrRedacted: false },
        ],
        isHeld: async () => false,
      }),
    ).rejects.toThrow(RetentionVerificationValidationError);
  });

  it("retry & authorization path: retries transient read failures, caches idempotencyKey, and blocks non-maintainers", async () => {
    const verifier = new RetentionEnforcementVerifier();
    let tries = 0;

    const r1 = await verifier.verify(
      maintainer,
      {
        fetchRecords: async () => {
          tries += 1;
          if (tries < 2) throw new Error("db_transient");
          return [];
        },
        isHeld: async () => false,
      },
      { now, idempotencyKey: "ver-1", maxAttempts: 3 },
    );
    const r2 = await verifier.verify(
      maintainer,
      { fetchRecords: async () => [], isHeld: async () => false },
      { now, idempotencyKey: "ver-1" },
    );

    expect(tries).toBe(2);
    expect(r1.alreadyProcessed).toBe(false);
    expect(r2.alreadyProcessed).toBe(true);

    await expect(
      verifier.verify(user, { fetchRecords: async () => [], isHeld: async () => false }),
    ).rejects.toThrow(RetentionVerificationAuthorizationError);
  });
});
