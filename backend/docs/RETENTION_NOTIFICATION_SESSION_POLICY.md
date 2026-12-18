# Retention Verification, Notification Deduplication, Session Invalidation & Policy Simulation

## 1. Retention Enforcement Verification (#1231)
- **Service**: `RetentionEnforcementVerifier` (`backend/src/services/retentionEnforcementVerifier.ts`)
- **Edge cases & recovery**: Verifies post-sweep records against TTL and active `RetentionHoldService` holds. Flags `RESIDUAL_EXPIRED_RECORD`, `HELD_RECORD_VIOLATION`, and `PREMATURE_PURGE_VIOLATION`, marking `rollbackRequired: true` when held or active data was prematurely touched.
- **Authorization**: Requires `admin.audit.read`.

## 2. Notification Deduplication and Delivery Receipts (#1230)
- **Service**: `NotificationDeduplicationDispatcher` (`backend/src/services/notificationDeduplicationDispatcher.ts`)
- **Edge cases & recovery**: Scopes deduplication by `(recipientWallet, deliveryMethod, dedupeKey)` within a configurable TTL window, attaches HMAC-SHA256 delivery receipts (`generateDeliveryReceipt` / `verifyDeliveryReceiptSignature`), and retries transient transport failures without caching failed/exhausted deliveries.
- **Authorization**: Requires `admin.audit.write` or matching `walletAddress`.

## 3. Security-Event Session Invalidation (#1233)
- **Service**: `SecurityEventInvalidationCoordinator` (`backend/src/services/securityEventInvalidation.ts`)
- **Edge cases & recovery**: Wraps `SecurityRevocationService.revokeForSecurityEvent` with `eventId` idempotency, conflict detection (`SecurityEventInvalidationConflictError`), retry on transient DB failures, and monotonic per-wallet `revokedBeforeMs` watermarks so newly issued sessions remain valid.
- **Authorization**: Requires `admin.recovery.write` or matching `walletAddress`.

## 4. Policy Simulation with Affected-Record Preview (#1232)
- **Service**: `PolicySimulationService` (`backend/src/services/policySimulationService.ts`)
- **Edge cases & rollback**: Read-only comparison of `baselineOverrides` vs `proposedOverrides` using `PolicyDryRunService` and `BusinessPolicyEngine`. Reports affected records, affected wallet counts, risk level (`NONE..CRITICAL`), and concrete `rollbackConstraints` before policy activation.
- **Authorization**: Requires `admin.audit.write`.
