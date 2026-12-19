export type DisputeStatus = "open" | "evidence_submitted" | "resolved" | "rejected";

export interface OwnershipDisputeRecord {
  disputeId: string;
  claimant: string;
  evidenceHash: string | null;
  status: DisputeStatus;
}

export function submitDisputeEvidence(
  record: OwnershipDisputeRecord,
  actor: string,
  evidenceHash: string,
): OwnershipDisputeRecord {
  if (actor !== record.claimant) {
    throw new Error("Unauthorized: only the claimant can submit evidence");
  }
  if (!/^[0-9a-f]{64}$/i.test(evidenceHash)) {
    throw new Error("Invalid evidence hash");
  }
  return {
    ...record,
    evidenceHash,
    status: "evidence_submitted",
  };
}

export function resolveOwnershipDispute(
  record: OwnershipDisputeRecord,
  reviewerRole: "arbitrator" | "claimant",
  accepted: boolean,
): OwnershipDisputeRecord {
  if (reviewerRole !== "arbitrator") {
    throw new Error("Unauthorized: arbitrator role required");
  }
  if (record.status !== "evidence_submitted") {
    throw new Error("Evidence must be submitted before resolution");
  }
  return {
    ...record,
    status: accepted ? "resolved" : "rejected",
  };
}
