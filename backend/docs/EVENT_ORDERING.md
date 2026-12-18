# Deterministic event ordering after restarts (#1276)

`src/services/eventOrdering.ts` defines the single order in which the indexer
applies chain events. `StellarIndexer.processRawEvents` uses it.

## Problem

- Ids were sorted with a string comparison. This is only correct for zero-padded
  Soroban TOIDs; for any other id shape `"10-0"` sorted before `"9-0"`.
- After a restart the indexer resumes from the persisted checkpoint
  (`setCursor(checkpoint.lastProcessedEventId)`). A source that re-delivered
  events at or before that checkpoint, such as an RPC failover or an overlapping
  window, had them re-applied, and the cursor could be set to an older id
  (cursor regression).

## Ordering contract (strict total order, independent of arrival order)

1. Ledger sequence: decoded from the TOID when the id is TOID-shaped, otherwise the event's `ledger` field.
2. Numeric id `<major>-<minor>` compared as BigInt (no padding dependence).
3. Non-numeric ids after numeric ones, by code-unit order.
4. `txHash` as the final tie-break, so even duplicated ids order identically.

## Resume contract

- The cursor at the start of a batch is the **watermark**. Events not strictly
  after it are skipped and counted in `duplicates`, never re-applied.
- The cursor only moves forward (`maxCursor`).
- `replayRange` clears the watermark for the bounded replay and restores the
  live cursor afterwards, so operator replays still re-process their window.

## Edge cases and recovery

- **Unknown id formats:** if two ids can't be compared numerically, the event is
  treated as new (never silently dropped). Ledger writes are idempotent, so the
  worst case is a counted duplicate.
- **Quarantine:** a poison event still halts the batch with the cursor at the last
  good event. After the decoder is fixed, retrying the same window resumes in order.
- **Rollback:** revert the PR. No schema or data migration is involved; the
  persisted checkpoint format (event id string) is unchanged.
