import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { enqueueWithRetry } from "../src/worker/enqueueWithRetry.js";
import { InMemoryJobStore } from "../src/worker/jobStore.js";
import { JobQueue } from "../src/worker/jobWorker.js";
import { QueueBackpressureError, QueueBackpressureManager } from "../src/worker/queueBackpressure.js";

const job = (key: string) => ({ type: "general", idempotencyKey: key, payload: {} });

function boundedQueue(maxQueueDepth: number) {
  const store = new InMemoryJobStore();
  const backpressureManager = new QueueBackpressureManager(store, { maxQueueDepth });
  return { store, queue: new JobQueue({ store, backpressureManager }) };
}

async function drain(store: InMemoryJobStore) {
  const now = new Date(Date.now() + 1000);
  for (const claimed of await store.claim({ workerId: "w", now, visibilityTimeoutMs: 60_000, limit: 50 })) {
    await store.complete(claimed.id, "w", now);
  }
}

describe("queue admission under load (#1211)", () => {
  it("never exceeds the bound when a burst arrives at once", async () => {
    const { store, queue } = boundedQueue(3);

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => queue.enqueue(job(`burst-${i}`)))
    );

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(3);
    expect(await store.list({ status: "queued" })).toHaveLength(3);
  });

  it("answers a repeated enqueue with the existing job even when full", async () => {
    const { queue } = boundedQueue(1);
    const first = await queue.enqueue(job("a"));

    const again = await queue.enqueue(job("a"));

    expect(again.created).toBe(false);
    expect(again.job.id).toBe(first.job.id);
  });

  it("retries after the advised delay and succeeds once the queue drains", async () => {
    const { store, queue } = boundedQueue(1);
    await queue.enqueue(job("a"));
    const delays: number[] = [];

    const result = await enqueueWithRetry(queue, job("b"), {
      sleep: async (ms) => {
        delays.push(ms);
        await drain(store);
      }
    });

    expect(result.created).toBe(true);
    expect(delays).toEqual([5000]);
  });

  it("gives up with the backpressure error when the queue stays full", async () => {
    const { queue } = boundedQueue(1);
    await queue.enqueue(job("a"));
    let waits = 0;

    await expect(
      enqueueWithRetry(queue, job("b"), { sleep: async () => void waits++ })
    ).rejects.toThrow(QueueBackpressureError);
    expect(waits).toBe(2);
  });

  it("is enabled by default in the app, behind the internal secret", async () => {
    const app = await buildApp({
      prisma: {} as any,
      internalSecret: "test-internal-secret",
      jobStore: new InMemoryJobStore()
    });
    const url = "/internal/jobs/pressure";

    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const authed = await app.inject({
      method: "GET",
      url,
      headers: { "x-internal-secret": "test-internal-secret" }
    });
    expect(authed.json().data.enabled).toBe(true);
    await app.close();
  });
});
