# Key rotation with overlapping validity (#1277)

Shared secrets that external callers present (`X-Api-Key`, and
`X-Internal-Secret` wherever a keyring is wired in) can be rotated without a
window in which legitimate callers are rejected. Implementation:
`src/services/keyRotation.ts`, used by `requireApiKey` and `requireServiceAuth`.

## Procedure

1. **Start the overlap.** Deploy with
   ```
   API_KEY=<new key>
   API_KEY_PREVIOUS=<old key>
   API_KEY_PREVIOUS_EXPIRES_AT=2027-01-15T00:00:00Z
   ```
   Both keys authenticate. Responses to requests that used the old key carry
   `X-Key-Rotation: previous-key`, which lets you find callers that have not migrated yet.
2. **Migrate callers** to the new key before the expiry.
3. **Close the overlap.** At `API_KEY_PREVIOUS_EXPIRES_AT` the old key stops
   working by itself (plain `401 UNAUTHORIZED`). Remove the two `_PREVIOUS`
   variables at the next deploy. Leaving them in place until then is harmless.

## Rollback

To withdraw a new key, swap the values: the old key goes back to `API_KEY` and the
new key becomes `API_KEY_PREVIOUS` with a short expiry. Both stay valid while
the deploy propagates, so the rollback has no gap either.

## Rules enforced at boot (`parseEnv`)

| Configuration | Result |
| --- | --- |
| `API_KEY_PREVIOUS` without `API_KEY_PREVIOUS_EXPIRES_AT` | rejected: the overlap must be bounded |
| expiry more than 90 days out | rejected (`MAX_OVERLAP_MS`) |
| `API_KEY_PREVIOUS` equal to `API_KEY` | rejected |
| `API_KEY_PREVIOUS` or `_EXPIRES_AT` without its counterpart | rejected |
| expiry not ISO-8601 with offset | rejected |

## Edge cases

- **Expiry boundary:** `expiresAt` is exclusive. A request at exactly the expiry
  instant is rejected.
- **Expired or staged keys** (`notBefore` in the future) get the same 401 as
  an unknown key, so callers can't use the response to tell which keys exist.
- **Timing:** every configured key is compared with a constant-time digest
  comparison on every request, with no early exit.
- **Clock skew:** validity is judged by the server clock. Pick an expiry that
  leaves margin for skew between replicas.

## Compatibility

`requireApiKey(string | undefined)` and `requireServiceAuth(string)` keep their
signatures and behavior. A plain string becomes a single-key ring. With no
`_PREVIOUS` variables set, behavior is identical to before. No data migration.
Internal routes still receive `INTERNAL_SERVICE_SECRET` as a string. To rotate
those, pass a `KeyRing` to `requireServiceAuth` in the same way (follow-up).
