# Background queue admission

The app now creates its job queue with `QueueBackpressureManager` and the default
limits in `src/worker/queueBackpressure.ts`. `GET /internal/jobs/pressure`
(internal secret required) reports depth and rejections.

## Behaviour

| Situation | Result |
| --- | --- |
| Below the limits | Job is queued |
| At a limit | `QueueBackpressureError` (429) with a retry delay |
| Same idempotency key again | Existing job returned, even when full |
| Draw proof rejected | Retried up to 3 tries, then logged |

## Edge cases and recovery

- Admission is serialized inside one process. Several replicas sharing one store
  can still overshoot the bound by the number of replicas.
- A custom `JobStore` without `findByIdempotencyKey` rejects duplicates when full.
- If a draw proof is still rejected after the retries, the failure is logged with
  its `actionId`; generate the proof again once the queue drains.
- To roll back, remove `backpressureManager` from `src/app.ts`. No schema or
  stored job changes.
