# Backend reliability slices (#1217, #1218, #1220, #1221)

## Expiring capability grants (#1221)

`CapabilityService` issues HMAC-signed tokens bound to one action, one wallet
and one scope. Grants expire at `expiresAt` and can be revoked by nonce.

- Normal: verify succeeds while the token is unexpired and unused.
- Failure: tampered or malformed tokens are rejected; verification never throws
  the raw parse error.
- Retry: `grant()` is fresh each time, and `revoke()` is idempotent.
- Authorization: a token for another wallet or action fails with `scope`.
- Rollback: revocation is the rollback — no database state is changed.

## Concurrent edits (#1220)

`assertVersion(expected, actual)` rejects stale writes with
`VersionConflictError`. `mergeEdits()` performs a three-way merge; only fields
changed on one side are auto-applied. Fields changed on both sides are reported
as conflicts and keep the local value.

- Recovery: the caller re-reads the record, presents conflicts, and retries
  with the merged value. Retrying with the merged value is a no-op.

## Correlation IDs (#1218)

API requests already get a `Correlation-Id` header from
`middleware/correlation.ts`. `withWorkerCorrelation()` gives each cron tick a
generated ID (or reuses an incoming one), attaches it to a child logger, and
logs start/completion/failure with duration.

- Failure: worker errors are logged with the ID and rethrown to the caller.
- No API contract changes; log fields are additive.

## Dead-letter inspection and retry (#1217)

`DeadLetterStore.deadLetter()` stores redacted payloads; `inspect()` only ever
returns redacted entries. `retry()` requires a `referenceId` and marks an entry
resolved only after the handler succeeds.

- Failure: handler errors leave the entry unresolved so it can be retried.
- Safety: passwords, tokens, API keys, authorization headers and confession
  content are replaced with `[REDACTED]`.
- Rollback: no side effects are rolled back automatically; retries must be
  idempotent at the handler level (use the reference id).

## Verification

Unit tests accompany each slice under `backend/src`:
`capabilities.test.ts`, `optimisticConcurrency.test.ts`,
`workerCorrelation.test.ts`, `deadLetter.test.ts`.
