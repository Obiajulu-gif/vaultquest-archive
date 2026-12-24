# Escrow State Conformance

## Canonical state model

Escrow settlement records use the following states:

- `Unresolved`: no successful settlement exists and retry is safe.
- `Resolving`: a settlement transaction is in flight.
- `Resolved`: the settlement completed successfully.
- `Refunded`: the settlement completed as a refund.
- `PendingVerification`: the transaction submitted successfully, but independent payout facts have not yet matched the recipient and amount.

Settlement types are `release`, `distribute`, and `refund`.

## Transition and retry rules

- A transient submit or sequence failure retries with exponential backoff and reloads the account sequence.
- Exhausted or non-retryable failures persist `Unresolved` and leave a safe retry path.
- `Resolved` and `Refunded` are terminal. Repeated calls return the existing transaction hash without resubmission.
- `PendingVerification` never resubmits the successful transaction. It rechecks finalized payout facts on later calls.
- A payout fact mismatch or missing indexer event remains `PendingVerification`.
- Once facts match, a release/distribute becomes `Resolved`; a refund becomes `Refunded`.

## Authorization and recovery

Contract escrow release is governed by the existing proposal and multisig model:

- Only approved signers may propose or approve escrow release.
- Release approval uses the proposal's frozen signer threshold and governance epoch.
- Invalid or insufficient-reserve releases fail before the proposal or execution mutates custody.
- Duplicate approval, stale governance snapshots, expired proposals, and unauthorized callers revert without a payout.
- Failed execution or payout-verification should be reconciled from chain facts, never by automatically repeating a transaction that already succeeded on-chain.

## Compatibility and rollback

This conformance work adds no database migration, contract storage field, public method, or API response field. Existing `VaultSettlement` states and settlement types remain unchanged. Rollback is a normal code revert or proxy rollback; terminal settlements and submitted transaction hashes must not be replayed. Any forward-fix for drift should update canonical contract mappings and existing state machinery together.
