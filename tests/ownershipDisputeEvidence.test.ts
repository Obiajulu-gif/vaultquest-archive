import { describe, expect, it } from "vitest";
import {
  resolveOwnershipDispute,
  submitDisputeEvidence,
  type OwnershipDisputeRecord,
} from "../src/lib/ownershipDisputeEvidence";

describe("ownership dispute evidence workflow", () => {
  const base: OwnershipDisputeRecord = {
    disputeId: "disp-1",
    claimant: "GCLAIMANT",
    evidenceHash: null,
    status: "open",
  };
  const validHash = "a".repeat(64);

  it("submits evidence and resolves dispute for authorized actors", () => {
    const submitted = submitDisputeEvidence(base, "GCLAIMANT", validHash);
    expect(submitted.status).toBe("evidence_submitted");

    const resolved = resolveOwnershipDispute(submitted, "arbitrator", true);
    expect(resolved.status).toBe("resolved");
  });

  it("rejects unauthorized actors and malformed hashes", () => {
    expect(() => submitDisputeEvidence(base, "GOTHER", validHash)).toThrow(/Unauthorized/);
    expect(() => submitDisputeEvidence(base, "GCLAIMANT", "bad")).toThrow(/Invalid evidence hash/);

    const submitted = submitDisputeEvidence(base, "GCLAIMANT", validHash);
    expect(() => resolveOwnershipDispute(submitted, "claimant", true)).toThrow(/Unauthorized/);
  });
});
