export type RareFailureKind =
  | "stale_nonce"
  | "partial_rollback"
  | "expired_attestation"
  | "rate_limit_backoff";

export interface RareFailureFixture {
  id: string;
  kind: RareFailureKind;
  retryable: boolean;
  httpStatus: number;
  recoveryAction: string;
}

export const RARE_FAILURE_FIXTURES: readonly RareFailureFixture[] = [
  {
    id: "seed-stale-nonce",
    kind: "stale_nonce",
    retryable: true,
    httpStatus: 409,
    recoveryAction: "Refresh sequence number and retry submission",
  },
  {
    id: "seed-partial-rollback",
    kind: "partial_rollback",
    retryable: true,
    httpStatus: 500,
    recoveryAction: "Re-run idempotent rollback compensator",
  },
  {
    id: "seed-expired-attestation",
    kind: "expired_attestation",
    retryable: false,
    httpStatus: 401,
    recoveryAction: "Request fresh verifier signature",
  },
  {
    id: "seed-rate-limit",
    kind: "rate_limit_backoff",
    retryable: true,
    httpStatus: 429,
    recoveryAction: "Back off exponentially and retry",
  },
];

export function getRareFailureFixture(kind: RareFailureKind): RareFailureFixture {
  const found = RARE_FAILURE_FIXTURES.find((f) => f.kind === kind);
  if (!found) throw new Error(`Unknown rare failure fixture: ${kind}`);
  return found;
}
