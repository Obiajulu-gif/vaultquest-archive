# Reliability slices (#1234, #1236, #1237, #1238)

## Deterministic mixed-status ordering (#1234)

`sortByStatus` ranks by status, then newest activity, then id. Unknown statuses
sort after known ones. The comparator always resolves ties by id, so paginated
lists are stable across requests. Recovery: callers re-sort the full result set
when a status changes; no stored state is modified.

## Ownership transfer acceptance and expiry (#1236)

`OwnershipTransferService.propose()` creates a short-lived signed transfer bound
to one asset, one current owner and one recipient. `accept()` verifies the
signature, expiry, cancellation state, and that the acceptor is the named
recipient. Acceptance is idempotent: retries return the original result.

- Failure: tampered tokens and wrong recipients are rejected.
- Recovery/rollback: `cancel()` invalidates a pending transfer; accepted
  transfers are not reversible through this API.

## Deployment rollback verification (#1237)

`verifyRollback()` checks version, artifact hash, health and timestamp. It is
pure, so retries with the same evidence produce the same verdict. Only `admin`
and `deployer` roles may verify. A failed verification reports the failed check
names so operators can retry after the artifact or health recovers.

## Permission-diff preview (#1238)

`diffPermissions()` compares current and proposed grants per resource without
applying them. Additions of `admin`, `owner` or `superuser` are flagged as
elevated. Resources and roles are sorted for a stable preview.

- Failure: an empty or identical policy yields no changes.
- Recovery/rollback: apply only the previewed diff; the previous policy is the
  rollback target.

## Verification

Unit tests: `deterministicOrder.test.ts`, `ownershipTransfer.test.ts`,
`rollbackVerification.test.ts`, `permissionDiff.test.ts`.
