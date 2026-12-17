import { describe, expect, it } from "vitest";
import { InMemoryJobStore } from "../src/worker/jobStore.js";

const WORKERS = ["w1", "w2", "w3"];
const VISIBILITY_MS = 1_000;
const START = Date.UTC(2026, 0, 1);
const SEEDS = Array.from({ length: 25 }, (_, i) => i + 1);

/** mulberry32: a tiny seeded generator, so a failing schedule can be rerun. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Plays one seeded interleaving of enqueue, claim, complete and fail. The trace
 * names jobs by idempotency key because job ids are random.
 */
async function replay(seed: number, steps = 200) {
  const rng = seeded(seed);
  const pick = (n: number) => Math.floor(rng() * n);
  const store = new InMemoryJobStore();
  const claims: Array<{ workerId: string; id: string; key: string }> = [];
  const trace: string[] = [];
  const finished = new Set<string>();
  let rejectedAcks = 0;
  let clock = START;

  for (let step = 0; step < steps; step++) {
    clock += pick(400);
    const now = new Date(clock);
    const workerId = WORKERS[pick(WORKERS.length)]!;
    const action = pick(4);

    if (action === 0) {
      const key = `k${pick(12)}`;
      const { created } = await store.enqueue(
        { type: "replay", idempotencyKey: key, payload: {}, maxAttempts: 3 },
        now
      );
      trace.push(`enqueue ${key} ${created}`);
    } else if (action === 1) {
      const claimed = await store.claim({
        workerId,
        now,
        visibilityTimeoutMs: VISIBILITY_MS,
        limit: 1 + pick(3)
      });
      for (const job of claimed) {
        // A finished job must never be handed out again.
        expect(finished.has(job.idempotencyKey)).toBe(false);
        claims.push({ workerId, id: job.id, key: job.idempotencyKey });
        trace.push(`claim ${workerId} ${job.idempotencyKey} #${job.attempts}`);
      }
    } else if (claims.length > 0) {
      const index = pick(claims.length);
      const claim = claims[index]!;
      const job = (await store.get(claim.id))!;
      const owns = job.status === "running" && job.lockedBy === claim.workerId;
      const dead = job.attempts >= job.maxAttempts;
      const accepted =
        action === 2
          ? await store.complete(claim.id, claim.workerId, now)
          : await store.fail(
              claim.id,
              claim.workerId,
              {
                failure: {
                  attempt: job.attempts,
                  at: now.toISOString(),
                  code: "INTERNAL",
                  message: "boom",
                  retryable: true
                },
                dead,
                retryAt: dead ? undefined : new Date(clock + 100)
              },
              now
            );

      // Only the worker holding the lock may record an outcome.
      expect(accepted).toBe(owns);
      if (!accepted) rejectedAcks += 1;
      if (accepted && (action === 2 || dead)) finished.add(claim.key);
      // Some claims are kept, to model a late or repeated acknowledgement.
      if (rng() < 0.7) claims.splice(index, 1);
      trace.push(`${action === 2 ? "complete" : "fail"} ${claim.workerId} ${claim.key} ${accepted}`);
    }
  }

  const state = (await store.list({ limit: 100 }))
    .map((j) => `${j.idempotencyKey} ${j.status} ${j.attempts} ${j.failures.length}`)
    .sort();

  return { trace, state, rejectedAcks };
}

describe("deterministic replay of concurrent job state changes (#1210)", () => {
  it("replays every seeded schedule to the same trace and final state", async () => {
    let retries = 0;
    let rejected = 0;

    for (const seed of SEEDS) {
      const first = await replay(seed);
      const second = await replay(seed);
      expect(second, `seed ${seed}`).toEqual(first);

      const keys = first.state.map((line) => line.split(" ")[0]);
      expect(new Set(keys).size).toBe(keys.length);
      retries += first.trace.filter((line) => line.startsWith("claim") && !line.endsWith("#1")).length;
      rejected += first.rejectedAcks;
    }

    // Guards against schedules too gentle to exercise anything.
    expect(retries).toBeGreaterThan(0);
    expect(rejected).toBeGreaterThan(0);
  });

  it("rejects a stale worker after its job is reclaimed", async () => {
    const store = new InMemoryJobStore();
    await store.enqueue(
      { type: "replay", idempotencyKey: "k", payload: {}, maxAttempts: 3 },
      new Date(START)
    );
    const claim = (workerId: string, at: number) =>
      store.claim({ workerId, now: new Date(at), visibilityTimeoutMs: VISIBILITY_MS, limit: 1 });

    const [job] = await claim("w1", START);
    expect(await store.complete(job!.id, "w2", new Date(START))).toBe(false);

    expect(await claim("w2", START + VISIBILITY_MS)).toHaveLength(1);
    expect(await store.complete(job!.id, "w1", new Date(START + VISIBILITY_MS))).toBe(false);
    expect(await store.complete(job!.id, "w2", new Date(START + VISIBILITY_MS))).toBe(true);
  });

  it("never gives the same job to two workers claiming at once", async () => {
    const store = new InMemoryJobStore();
    for (let i = 0; i < 10; i++) {
      await store.enqueue(
        { type: "replay", idempotencyKey: `k${i}`, payload: {}, maxAttempts: 3 },
        new Date(START)
      );
    }

    const batches = await Promise.all(
      ["a", "b", "c", "d", "e"].map((workerId) =>
        store.claim({ workerId, now: new Date(START), visibilityTimeoutMs: VISIBILITY_MS, limit: 3 })
      )
    );
    const ids = batches.flat().map((j) => j.id);

    expect(ids).toHaveLength(10);
    expect(new Set(ids).size).toBe(10);
  });
});
