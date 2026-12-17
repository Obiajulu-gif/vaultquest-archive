import { describe, expect, it } from "vitest";
import {
  RollbackVerificationError,
  verifyRollback,
  type RollbackEvidence,
} from "./rollbackVerification.js";

const evidence: RollbackEvidence = {
  expectedVersion: "v1.2.3",
  actualVersion: "v1.2.3",
  expectedArtifactHash: "sha256:abc",
  actualArtifactHash: "sha256:abc",
  healthy: true,
  checkedAt: "2026-12-17T12:00:00.000Z",
};

describe("verifyRollback", () => {
  it("verifies a restored deployment", () => {
    const result = verifyRollback(evidence, "admin");
    expect(result.verified).toBe(true);
    expect(result.checks).toHaveLength(4);
  });

  it("reports each failed check", () => {
    const result = verifyRollback(
      { ...evidence, actualVersion: "v2.0.0", healthy: false },
      "deployer",
    );
    expect(result.verified).toBe(false);
    expect(result.reason).toContain("version_matches");
    expect(result.reason).toContain("service_healthy");
  });

  it("is deterministic on retry", () => {
    expect(verifyRollback(evidence, "admin")).toEqual(verifyRollback(evidence, "admin"));
  });

  it("denies unauthorized operators", () => {
    expect(() => verifyRollback(evidence, "viewer")).toThrow(RollbackVerificationError);
  });
});
