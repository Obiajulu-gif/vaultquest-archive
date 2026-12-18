# Fraud Review Queue, Projection Reconciliation, and Multi-Step Recovery

## 1. Deterministic Fraud Review Queue (#836)
- **Service**: `FraudReviewQueueService` (`backend/src/services/fraudReviewQueue.ts`)
- **Signals & Thresholds**: Integrates `assessActionRisk` (`actionRiskScoring.ts`) and high-value impact thresholds to queue suspicious high-impact actions in `PENDING_REVIEW` before execution.
- **Privacy & Authorization**: Non-maintainers viewing the queue receive redacted evidence (`actorAddress` masked, `rawPayloadSummary` nulled, `redacted: true`). Only `MAINTAINER` or `ADMIN` may resolve items (`APPROVED` / `REJECTED`).
- **Audit & Idempotency**: Every resolution appends an immutable `FraudAuditEntry`. Replaying a resolution with the same `idempotencyKey` and outcome is idempotent; conflicting outcomes return `FraudReviewConflictError`.

## 2. Source-State vs. Cached-Projection Reconciliation (#1034)
- **Service**: `ProjectionReconciliationService` (`backend/src/services/projectionReconciliation.ts`)
- **Checks**: Detects `MISSING_PROJECTION`, `STALE_PROJECTION`, `VALUE_MISMATCH`, and `ORPHANED_PROJECTION`.
- **Recovery**: Defaults to `dryRun: true`; setting `dryRun: false` repairs/deletes mismatched cache entries deterministically. Transient read failures retry up to `maxAttempts`.

## 3. Permission-Aware Export with Redaction (#1033)
- **Service**: `backend/src/services/dataExport.ts` (verified via `backend/tests/dataExport.spec.ts` and `sensitive-export-access.spec.ts`).

## 4. Deterministic Multi-Step Recovery (#1032)
- **Tests**: `backend/src/services/multiStepRecovery.spec.ts` verifies checkpointed resume without duplicate step execution, rollback on permanent failure, deterministic cursor stability, and authorization.
