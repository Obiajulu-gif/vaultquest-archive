/**
 * Deployment rollback verification (#1237).
 *
 * Verifies that a rollback actually restored the previous artifact and that
 * the service is healthy again. Checks are pure so the same inputs always
 * produce the same result, making verification safe to retry.
 */
export interface RollbackEvidence {
  expectedVersion: string;
  actualVersion: string;
  expectedArtifactHash: string;
  actualArtifactHash: string;
  healthy: boolean;
  checkedAt: string;
}

export interface RollbackVerification {
  verified: boolean;
  checks: { name: string; passed: boolean }[];
  reason?: string;
}

export class RollbackVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RollbackVerificationError";
  }
}

const ALLOWED_OPERATOR_ROLES = ["admin", "deployer"] as const;

export function verifyRollback(
  evidence: RollbackEvidence,
  operatorRole: string,
): RollbackVerification {
  if (!ALLOWED_OPERATOR_ROLES.includes(operatorRole as (typeof ALLOWED_OPERATOR_ROLES)[number])) {
    throw new RollbackVerificationError("Operator is not authorized to verify rollbacks");
  }

  const checks = [
    { name: "version_matches", passed: evidence.expectedVersion === evidence.actualVersion },
    {
      name: "artifact_hash_matches",
      passed: evidence.expectedArtifactHash === evidence.actualArtifactHash,
    },
    { name: "service_healthy", passed: evidence.healthy },
    { name: "timestamp_present", passed: !Number.isNaN(Date.parse(evidence.checkedAt)) },
  ];

  const failed = checks.filter((check) => !check.passed).map((check) => check.name);
  return {
    verified: failed.length === 0,
    checks,
    ...(failed.length > 0 ? { reason: `Failed checks: ${failed.join(", ")}` } : {}),
  };
}
