import { describe, expect, it, vi } from "vitest";
import {
  IdempotencyConflictError,
  InvalidIdempotencyKeyError,
  payloadFingerprint,
  SubmissionAuthorizationError,
  SubmissionDeduplicator,
} from "../lib/submission-dedup";

type Deposit = { poolId: string; amount: string };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const KEY = "deposit-0001";
const payload: Deposit = { poolId: "pool-1", amount: "10" };

describe("duplicate-submission concurrency (#1178)", () => {
  it("normal path: N concurrent duplicates run the handler exactly once", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>();
    const gate = deferred<string>();
    const handler = vi.fn(() => gate.promise);

    const submissions = Array.from({ length: 25 }, () => dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler));
    await Promise.resolve();
    expect(dedup.pending).toBe(1);
    gate.resolve("tx-abc");
    const results = await Promise.all(submissions);

    expect(handler).toHaveBeenCalledTimes(1);
    expect(new Set(results.map((r) => r.value))).toEqual(new Set(["tx-abc"]));
    expect(results.filter((r) => r.outcome === "executed")).toHaveLength(1);
    expect(results.filter((r) => r.outcome === "joined")).toHaveLength(24);
    expect(dedup.pending).toBe(0);
  });

  it("replays the stored result for duplicates after completion, until the TTL expires", async () => {
    let t = 0;
    const dedup = new SubmissionDeduplicator<Deposit, string>({ ttlMs: 1_000, now: () => t });
    const handler = vi.fn(async () => `tx-${handler.mock.calls.length}`);
    await dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler);
    const replay = await dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload: { amount: "10", poolId: "pool-1" } }, handler);
    expect(replay).toEqual({ outcome: "replayed", value: "tx-1" });
    t += 1_001;
    expect(await dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler)).toEqual({ outcome: "executed", value: "tx-2" });
  });

  it("deduplicates when the authorizer is async and duplicates interleave", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>({ authorize: async () => { await new Promise((r) => setTimeout(r, 1)); return true; } });
    const handler = vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); return "tx"; });
    const results = await Promise.all([1, 2, 3, 4].map(() => dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler)));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.outcome).sort()).toEqual(["executed", "joined", "joined", "joined"]);
  });

  it("failure path: concurrent duplicates all observe the failure and nothing is stored", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>();
    const gate = deferred<string>();
    const handler = vi.fn(() => gate.promise);
    const a = dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler);
    const b = dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler);
    gate.reject(new Error("rpc timeout"));
    await expect(a).rejects.toThrow("rpc timeout");
    await expect(b).rejects.toThrow("rpc timeout");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(dedup.pending).toBe(0);
  });

  it("retry path: after a failure the same key executes again", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>();
    const handler = vi.fn().mockRejectedValueOnce(new Error("rpc timeout")).mockResolvedValueOnce("tx-retry");
    await expect(dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler)).rejects.toThrow();
    await expect(dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler)).resolves.toEqual({ outcome: "executed", value: "tx-retry" });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("rejects key reuse with a different payload, both in flight and after completion", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>();
    const gate = deferred<string>();
    const first = dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, () => gate.promise);
    await expect(dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload: { ...payload, amount: "99" } }, async () => "x"))
      .rejects.toBeInstanceOf(IdempotencyConflictError);
    gate.resolve("tx");
    await first;
    await expect(dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload: { ...payload, amount: "99" } }, async () => "x"))
      .rejects.toBeInstanceOf(IdempotencyConflictError);
  });

  it("authorization path: denied callers never run, join or reserve", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>({ authorize: (r) => r.actorId !== "mallory" });
    const gate = deferred<string>();
    const handler = vi.fn(() => gate.promise);
    const alice = dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, handler);
    await expect(dedup.submit({ actorId: "mallory", idempotencyKey: KEY, payload }, handler)).rejects.toBeInstanceOf(SubmissionAuthorizationError);
    gate.resolve("tx");
    await alice;
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("scopes keys per actor so one actor cannot replay another's result", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>();
    await dedup.submit({ actorId: "alice", idempotencyKey: KEY, payload }, async () => "alice-tx");
    const bob = await dedup.submit({ actorId: "bob", idempotencyKey: KEY, payload }, async () => "bob-tx");
    expect(bob).toEqual({ outcome: "executed", value: "bob-tx" });
  });

  it("validates idempotency keys before doing anything", async () => {
    const dedup = new SubmissionDeduplicator<Deposit, string>();
    const handler = vi.fn(async () => "x");
    for (const bad of ["", "short", "has space here", "x".repeat(129)]) {
      await expect(dedup.submit({ actorId: "alice", idempotencyKey: bad, payload }, handler)).rejects.toBeInstanceOf(InvalidIdempotencyKeyError);
    }
    expect(handler).not.toHaveBeenCalled();
  });

  it("fingerprints payloads independent of key order and undefined fields", () => {
    expect(payloadFingerprint({ a: 1, b: { d: 2, c: [3] } })).toBe(payloadFingerprint({ b: { c: [3], d: 2 }, a: 1, z: undefined }));
    expect(payloadFingerprint({ a: 1n })).not.toBe(payloadFingerprint({ a: 1 }));
  });
});
