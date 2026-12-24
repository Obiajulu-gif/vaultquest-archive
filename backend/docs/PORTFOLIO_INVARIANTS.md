# Portfolio balance and ownership invariants

`GET /portfolio/summary` checks two rules and lists any breach in
`invariant_violations`. The field is new; every existing field keeps its shape.

| Rule | Breach | Effect |
| --- | --- | --- |
| `NON_NEGATIVE_BALANCE` | A vault's confirmed withdrawals exceed its confirmed deposits | Reported; the vault stays out of `active_positions` |
| `PAYOUT_RECIPIENT_MATCH` | A claim's finalized event names a different recipient | Left out of `claimable_amount` and counted in `invalid_action_count` |

## Edge cases

- A negative balance usually means a deposit is not confirmed or indexed yet.
- An event that names no recipient passes the ownership check, as before.
- `select_winner` is not ownership-checked: the wallet that selects a winner is
  not necessarily the recipient.

## Recovery and rollback

Nothing is written, so there is no data to repair on the summary side. A balance
breach clears on the next request once the missing rows are reconciled (see
`npm run indexer:backfill`). To roll back, revert the change: no schema or stored
data depends on it.
