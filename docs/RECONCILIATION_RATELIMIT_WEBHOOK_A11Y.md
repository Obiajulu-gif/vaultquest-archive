# Reconciliation reports, rate-limit telemetry, signed webhooks, status a11y

Covers #1278, #1279, #1280 and #1181. Each section lists the normal, failure,
retry and authorization paths, edge cases, and how to recover or roll back.

## #1278 Projection reconciliation reports

Module: `backend/src/services/projectionReconciliationReport.ts`
Tests: `backend/tests/projectionReconciliationReport.spec.ts`

`ProjectionReconciliationReporter.generate()` wraps the existing
`ProjectionReconciliationService` (#1034) and returns a report with per-kind
counts, a drift ratio, a health verdict, per-record repair outcomes, and a
rollback plan.

| Path | Behaviour |
| --- | --- |
| Normal | Dry run by default. No writes. Health is `HEALTHY` (no drift), `DRIFTED`, or `CRITICAL`. |
| Failure | A repair write that still fails after `maxRepairAttempts` is marked `FAILED` with its error; the run continues and health is `CRITICAL`. Read failures are retried `maxReadAttempts` times and then thrown. |
| Retry | Repair writes are retried per record. Reusing an `idempotencyKey` returns the stored report (`alreadyProcessed: true`) without writing again. |
| Authorization | `OPERATOR` may generate dry-run reports. Applying repairs (`dryRun: false`) and `rollback()` need `ADMIN` or `SYSTEM`. `USER` is rejected. |

Health rules: any repair failure, or drift ratio at or above
`criticalDriftRatio` (default 10%), is `CRITICAL`. Drift that was fully
repaired below the threshold is still `DRIFTED`, so the event is recorded.

Edge cases:
- Drift ratio uses the larger of source count and distinct keys seen, so a
  cache full of orphans against an empty source does not divide by zero.
- A failed repair is never in the rollback plan: nothing was written.
- The cache snapshot is retaken on each read retry, so the plan reflects the
  state that was actually reconciled.

Rollback: `rollback(actor, report, { restoreCached, deleteCached })` replays
the plan. Records that existed before are restored to their previous
version/checksum; records the run created are deleted. Steps are independent,
and the result lists failed keys. Both writes are idempotent, so calling
rollback again with the same report is safe.

Contract: `ProjectionReconciliationService` is unchanged. The reporter is a
new, additive module.

## #1279 Rate-limit telemetry and abuse thresholds

Module: `lib/rate-limit-telemetry.ts`
Tests: `tests/rate-limit-telemetry.test.ts`

Sliding-window limiter per route and subject. Every decision emits a
`rate_limit.decision` event; blocks emit `rate_limit.blocked` and
`rate_limit.unblocked`.

| Outcome | Meaning |
| --- | --- |
| `ok` | Under the soft threshold. |
| `warn` | At or above `warnRatio` (default 0.8) of the limit. Still allowed. |
| `throttled` | Over the limit. `Retry-After` is the time until the oldest hit leaves the window. |
| `blocked` | `blockAfterBreaches` breaches within `breachWindowMs`. Rejected for `blockDurationMs`. |
| `exempt` | Role in `exemptRoles` (default `SYSTEM`). Allowed and still recorded. |

| Path | Behaviour |
| --- | --- |
| Normal | Responses carry `RateLimit-Limit` and `RateLimit-Remaining`. |
| Failure | Over-limit requests get `Retry-After`. A throwing or rejecting telemetry sink never changes a decision; dropped events are counted in `droppedEvents`. |
| Retry | Rejected retries inside one window count as one breach, so a client that honours `Retry-After` is not escalated to a block. |
| Authorization | `unblock()` needs `ADMIN` or `SYSTEM`. `snapshot()` needs `OPERATOR` or higher. |

Edge cases:
- Invalid policy (non-positive limit, window under 1s, breach window shorter
  than the rate window) throws `RateLimitConfigError` at construction.
- State is in memory and per process. Subject count is capped at 50,000; idle,
  unblocked subjects are evicted first.
- Blocks expire on their own; the next request after expiry emits
  `rate_limit.unblocked` and clears breach history.

Rollback: an over-eager block is lifted with `unblock(subject, admin)`. The
module is not wired into `@fastify/rate-limit` (backend/src/app.ts), so
removing a caller's use of it restores previous behaviour.

## #1280 Signed webhook timestamp and replay checks

Module: `lib/signed-webhook.ts`
Tests: `tests/signed-webhook.test.ts`

Header: `VaultQuest-Signature: t=<unix seconds>,v1=<hex hmac>[,v1=...]`.
The HMAC-SHA256 covers `${t}.${rawBody}`, so the timestamp cannot be moved
without breaking the signature.

Check order and responses:

1. Missing or malformed header, bad JSON, or no event id: `400 malformed`.
2. No configured secret matches any `v1`: `401 invalid_signature`.
3. `|now - t|` over tolerance (default 300s, both directions): `401 timestamp_outside_tolerance`.
4. Event id already reserved: `200 duplicate` (acknowledged, handler not run).
5. Handler throws: `500 handler_failed`, and the reservation is released.

| Path | Behaviour |
| --- | --- |
| Normal | Handler runs once per event id. |
| Failure | Tampered body, wrong secret, or moved timestamp is rejected. Signature is checked before the timestamp, so unauthenticated callers learn nothing about clock skew. |
| Retry | Sender retries with a new timestamp and signature are still recognised by event id. After a handler failure the id is released, so the next retry is processed. |
| Authorization | Only holders of a configured secret can produce an accepted request. Several secrets may be active for rotation. |

Edge cases:
- Event ids are kept for twice the tolerance window. Any replay old enough to
  have left the store fails the timestamp check instead.
- A retry that arrives while the first delivery is still running is
  acknowledged as a duplicate. If the first then fails it returns 500, and the
  sender's next retry is processed.
- `InMemoryReplayStore` is per process. With several instances, implement
  `ReplayStore` with an atomic shared store (for example Redis `SET NX PX`).
- Secrets shorter than 16 characters and tolerances outside 1-3600s are
  rejected at construction.

Rotation and rollback: add the new secret first (`secrets: [new, old]`),
switch the sender, then remove the old one. To roll back, put the old secret
back in the list. `lib/webhook-replay.ts` (#852) is unchanged.

## #1181 Keyboard and async status accessibility

Component: `components/app/SystemStatusBanner.jsx`
Tests: `tests/system-status-banner-a11y.test.jsx`

| Path | Behaviour |
| --- | --- |
| Normal | Refresh and details buttons are reachable by Tab. Details toggles with Enter or Space, has `aria-controls`, and Escape collapses it and returns focus to the toggle. |
| Async status | A polite `role="status"` region announces "Checking service status…" and then the result after a manual refresh. Background polling does not announce. The banner has `aria-busy` while checking. |
| Retry | The refresh button uses `aria-disabled` instead of `disabled` while busy, so keyboard focus is not lost. Repeated Enter presses start one check. |
| Failure | A same-origin non-2xx health response is now shown as an outage (`HTTP <status>`) instead of operational. |
| Authorization | A 401/403 from the health endpoint is shown as degraded with "Not authorized to check this service", and the announcement says so. |

Edge cases:
- When a refresh clears every issue, the banner hides but the status region
  stays mounted so "All services operational" is still announced.
- Cross-origin `no-cors` checks return opaque responses with no status; these
  are still treated as reachable.

Contract: the banner keeps `role="alert"`, its button labels, and its default
export. `describeStatusResult` is a new named export. To roll back, revert the
component file; nothing else depends on the new behaviour.
