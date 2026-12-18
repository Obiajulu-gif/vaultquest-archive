# Resilience and export hardening (#1177, #1178, #1179, #1215)

Four small, dependency-free modules in `lib/`, each with its own test file. They
are additive: no existing export changes shape, and nothing is wired into a
route or component yet. Callers opt in.

| Issue | Module | Tests |
|-------|--------|-------|
| #1177 Bounded cache invalidation and stale detection | `lib/bounded-cache.ts` | `tests/bounded-cache.test.ts` |
| #1215 Dependency outage fallback | `lib/degraded-fallback.ts` (extended) | `tests/dependency-outage-fallback.test.ts`, `lib/degraded-fallback.test.ts` |
| #1178 Duplicate-submission concurrency | `lib/submission-dedup.ts` | `tests/duplicate-submission-concurrency.test.ts` |
| #1179 Privacy-safe export with field-level authorization | `lib/privacy-safe-export.ts` (extended) | `tests/field-authorized-export.test.ts` |

Run them with:

```bash
pnpm vitest run tests/bounded-cache.test.ts tests/dependency-outage-fallback.test.ts \
  tests/duplicate-submission-concurrency.test.ts tests/field-authorized-export.test.ts \
  lib/degraded-fallback.test.ts
```

---

## #1177 `BoundedCache`

**Behavior**

- At most `maxEntries` entries; the least recently used is evicted first.
- An entry is `fresh` for `ttlMs`, `stale` for a further `maxStaleMs` (it can
  still be served as a fallback), and then gone.
- It is also `stale` (`staleReason: "version"`) when the source reports a newer
  version (`noteSourceVersion`) or the caller passes a higher `minVersion`.
- `getOrLoad` lets concurrent callers share one load. A failed load is not cached.
- Entries live in a `scope` (an actor id, or `"public"`).

**Authorization**

| Operation | Allowed for |
|-----------|-------------|
| `get` / `set` in a scope | the caller decides the scope; reads from another scope always miss |
| `invalidate(key)` / `invalidateScope` on your own scope | actors with `own.data.write` |
| the same on another actor's scope, `invalidateTag`, `clear` | `admin.recovery.write` (maintainers) |

Forbidden calls throw `CacheAuthorizationError` (`CACHE_INVALIDATION_FORBIDDEN`).

**Edge cases**

- *Load racing an invalidation*: each invalidation bumps a generation counter. A
  load that started earlier still returns its value to its caller but does not
  write it back, so invalidated data cannot come back.
- *Out-of-order writes*: `set` with a lower `version` than the cached one is ignored.
- *Unversioned entries with `minVersion`*: treated as stale (they cannot be proven current).
- *Key churn*: the per-key source-version index is pruned once it grows past 4×
  `maxEntries`, so it stays bounded too.
- *Clock skew*: a negative age is clamped to 0.

**Recovery / rollback**: `clear(maintainer)` drops every entry; the next read
reloads from the source. The cache is in-memory only, so a restart is also a full reset.

---

## #1215 Dependency outage fallback

`callWithDependencyFallback(live, options)` wraps a call to an external
dependency (Soroban RPC, indexer, price feed).

**Order of operations**

1. `authorize()` runs first. If it returns false the call throws
   `FallbackAuthorizationError` (`FALLBACK_FORBIDDEN`). No live call is made and
   no cached data is returned.
2. Up to `retry.attempts` live calls (default 3) with exponential backoff
   (`baseDelayMs * 2^n`, capped at `maxDelayMs`).
3. Errors for which `isRetryable` returns false (validation and caller bugs) are
   rethrown at once. They do not count against the circuit breaker.
4. If every attempt fails, or the circuit is open:
   - **reads** return the last-known-good value from `fallback.cache` with
     `source: "fallback"`, and `stale: true` when it is past its TTL;
   - **writes** never use the cache. They throw `DependencyUnavailableError`
     (`DEPENDENCY_UNAVAILABLE`, `retryable: true`, `retryAfterMs`).
   - With no usable cache entry, reads throw the same error.
5. A successful live read refreshes the fallback cache.

**Circuit breaker** (`DependencyCircuit`): `closed` → `open` after
`failureThreshold` consecutive failures. While open, live calls are skipped.
After `cooldownMs` it becomes `half-open`: exactly one probe is allowed. If the
probe succeeds the circuit closes; if it fails the circuit reopens.
`circuit.snapshot()` returns the existing `DependencySnapshot` shape, so it plugs
straight into `evaluateDegradedMode` and `fallbackAction`.

**Edge cases**

- No retry sleep happens once the circuit has opened mid-call, so callers are not
  delayed for retries that cannot run.
- Fallback lookups respect cache scope, so actor A's cached data is never served
  to actor B during an outage.
- Data past the stale window is not served. Showing nothing is safer than showing
  very old financial data.

**Recovery**: the circuit closes on its own on the first successful probe after
the cooldown. Calling `recordSuccess()` forces it closed. To roll back, stop
calling the wrapper: the original `fallbackAction` and `evaluateDegradedMode`
exports are unchanged.

---

## #1178 `SubmissionDeduplicator`

Guards in-process write paths against double clicks, retried fetches, multiple
tabs and redelivered webhooks.

| Situation | Result |
|-----------|--------|
| First submission | handler runs, `outcome: "executed"` |
| Concurrent duplicate (same actor, key and payload) | waits on the same run, `outcome: "joined"`; the handler runs only once |
| Duplicate after success, within `ttlMs` | stored result, `outcome: "replayed"` |
| Same key with a different payload | `IdempotencyConflictError` (`IDEMPOTENCY_KEY_REUSED`) |
| Handler fails | every concurrent caller gets the error, the key is released, and a retry runs again |
| `authorize` denies | `SubmissionAuthorizationError`; nothing is reserved, run or joined |
| Malformed key | `InvalidIdempotencyKeyError` before anything else happens |

**Edge cases**

- Keys are scoped per actor, so one actor reusing another's key cannot read the other's result.
- The check-and-reserve step is synchronous: there is no `await` between finding
  no reservation and creating one. This holds even with an async authorizer, as the tests show.
- Payload fingerprints sort object keys and drop `undefined` values, so the same
  payload built in a different order is not treated as a conflict.
- Completed results are capped at `maxEntries` (LRU, via `BoundedCache`).

**Rollback**: this is per-process. The backend `IdempotencyService`
(`docs/IDEMPOTENCY.md`) is still the cross-process source of truth, and its
contract is unchanged. Removing the wrapper restores the previous behavior.

---

## #1179 Field-level authorized export (v2)

`createFieldAuthorizedExport(records, request, now)` returns schema
`vaultquest.privacy-export.v2`.

| Field class | Owner (own records) | Maintainer (`admin.export.any`, other actors' records) |
|-------------|---------------------|---------------------------------------------------------|
| public (`id`, `amount`, `status`, …) | included | included |
| personal (`walletAddress`, `email`, `phone`) | included in full | masked (`GABC…WXYZ`, `a***@example.com`) |
| personal + permission (`ipAddress` needs `admin.audit_trail.export`) | redacted (`missing-permission`) | masked |
| secret (`privateKey`, `secret`, `token`, `kycDocument`) | redacted (`secret`) | redacted (`secret`) |
| unknown field | redacted (`unknown-field`) | redacted (`unknown-field`) |

**Authorization**

- The caller needs `own.data.export` or `admin.export.any`, plus a non-empty
  `actorId`. Otherwise it throws `ExportAuthorizationError` (`EXPORT_FORBIDDEN`).
- Non-maintainers receive only records whose `ownerField` (default `ownerId`)
  equals their actor id. Records without an owner are excluded (fail closed).
  `excludedRecordCount` reports how many were left out.

**Edge cases**

- Every requested field gets an entry in `fieldDecisions` with a reason, so
  consumers can tell users why a column is missing.
- Prototype keys (`__proto__`, `constructor`) are not valid fields.
- `bigint` values become strings, invalid `Date`s become `null`, and
  functions and symbols become `null`.
- If none of the requested fields can be exported, the call throws instead of
  returning an empty file.

**Retry**: output is deterministic for the same records, request and `now`, so a
retried export is byte-identical and keeps the same `exportId` (FNV-1a over the
body). Clients can use it to deduplicate downloads.

**Migration plan**: `createPrivacySafeExport` (v1) is unchanged and still never
exports personal fields. Callers move to v2 one at a time: switch the function,
set `ownerField` if records do not use `ownerId`, and accept the v2 schema
string. To roll back, switch the caller back to v1. Nothing is persisted, so no
data migration is needed.
