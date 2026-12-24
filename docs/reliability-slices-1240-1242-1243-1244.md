# Reliability slices (#1240, #1242, #1243, #1244)

## Malformed boundary inputs (#1240)

`parseBoundedInteger` and `normalizeText` clamp or reject malformed values
without throwing. `boundaryInputs.test.ts` fuzzes them with nulls, arrays,
objects, booleans, NaN/Infinity, exponent overflow strings and control chars.

- Recovery: invalid values fall back to a caller-supplied default.

## Bounded cache invalidation (#1242)

`BoundedCache` caps size and evicts the least-recently-used entry.
`invalidate(prefix)` only removes matching keys.

- Failure/retry: invalid capacity is rejected at construction.
- Rollback: clearing a wallet's cache refetches from the source of truth.

## Duplicate-submission concurrency (#1243)

`SubmissionGuard` models a unique-constraint single winner;
`withDuplicateGuard` releases claims on failure so retries can succeed. Release
is owner-scoped.

- Authorization: a different owner cannot release or hold another's claim.
- Concurrency: tests fire 20 simultaneous claims and assert exactly one winner.

## Field-authorized exports (#1244)

`projectExport` includes only fields explicitly allowed for the caller's role;
unauthorized fields are omitted, never blanked.

- Failure: unauthorized roles get `ExportAuthorizationError`.
- Rollback: exports are pure projections; no stored state changes.

## Verification

Unit tests: `boundaryInputs.test.ts`, `boundedCache.test.ts`,
`duplicateSubmission.test.ts`, `authorizedExport.test.ts`.
