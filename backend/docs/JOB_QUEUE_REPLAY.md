# Job queue replay tests

`tests/job-queue-replay.spec.ts` drives `InMemoryJobStore` through seeded
interleavings of enqueue, claim, complete and fail with an explicit clock, then
replays each seed and requires an identical trace and final state. It needs no
database.

It checks that a repeated idempotency key creates one job, that only the current
lock holder can record an outcome, and that a finished job is not claimed again.

## Edge cases and recovery

- A worker that stops responding loses its job after the visibility timeout; its
  late acknowledgement is rejected.
- The same worker id reclaiming its own job can acknowledge an older claim, since
  locks are fenced by worker id only.
- To reproduce a failure, run `replay(seed)` with the seed named in the assertion.

`PrismaJobStore` follows the same contract but is not covered by this spec.
The change is tests and documentation only, so there is nothing to roll back.
