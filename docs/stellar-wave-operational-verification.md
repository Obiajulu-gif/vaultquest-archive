# Stellar Wave operational verification

This repository already provides deterministic activity pagination, retention
controls, replay/idempotency protections, and recovery drills. This checklist
keeps those controls executable and reviewable.

## Activity history pagination

- Requests with the same filters must use `(createdAt DESC, id DESC)` ordering.
- A cursor must be bound to the authenticated wallet.
- Page boundaries must not duplicate or omit records when timestamps tie.
- The relevant test is `backend/tests/activity-timeline.spec.ts`.

## Retention controls

- Retention holds must prevent deletion.
- Transaction/support evidence retention must be configurable and audited.
- Relevant tests are `backend/tests/dataRetention*.spec.ts`.

## Replayed wallet actions

- Replayed wallet actions must return the original result or a deterministic
  idempotency response.
- Authorization and wallet-session checks must run before replayed mutations.
- Relevant tests are `backend/tests/deterministic-replay-concurrency.spec.ts`
  and `backend/tests/idempotency.spec.ts`.

## Chain-state recovery

Run the repository's focused recovery and chain-state checks:

```sh
pnpm --filter backend test -- deterministic-replay-concurrency.spec.ts
pnpm --filter backend test -- activity-timeline.spec.ts
pnpm --filter backend test -- dataRetention.spec.ts dataRetentionSensitiveData.spec.ts
```

Normal, failure, retry, and authorization cases must pass. Recovery or rollback
procedures must be documented in `backend/docs/BACKFILL_RECOVERY.md`.
