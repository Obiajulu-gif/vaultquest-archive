/**
 * #1223 - worst-case load and resource-budget tests.
 *
 * DB-free: exercises the in-memory worker primitives under worst-case input so
 * the budgets hold in any CI environment.
 *
 * Covered paths:
 *  - normal: large batches complete within the time and heap budgets.
 *  - failure: every effect failing leaves no claims stuck.
 *  - retry: replaying a fully completed batch performs zero provider calls.
 *  - authorization/fencing: a stale owner cannot overwrite a newer claim.
 *
 * Edge cases and recovery:
 *  - Budgets are deliberately loose (CI noise); they catch order-of-magnitude
 *    regressions such as accidental O(n^2) scans, not small drifts.
 *  - If a budget fails: rerun with `--expose-gc` to rule out GC noise, then
 *    bisect the last change to src/worker/. Reduce the batch size only as a
 *    temporary mitigation.
 */
import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import { InMemoryEffectLedger, summarizeEffectLedger } from "../src/worker/effectLedger.js";
import { SideEffectDispatcher } from "../src/worker/sideEffectDispatcher.js";
import { EffectCheckpointer, InMemoryCheckpointStore } from "../src/worker/effectCheckpoints.js";
import { runCancellable } from "../src/worker/jobCancellation.js";

const N = 5_000;
const TIME_BUDGET_MS = 5_000;
const HEAP_BUDGET_MB = 150;

async function measure<T>(fn: () => Promise<T>) {
  (globalThis as { gc?: () => void }).gc?.();
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const result = await fn();
  return {
    result,
    elapsedMs: performance.now() - t0,
    heapMB: (process.memoryUsage().heapUsed - heap0) / 1024 / 1024,
  };
}

describe("worst-case budgets (#1223)", () => {
  it("dispatches a large batch of distinct effects within time and heap budgets", async () => {
    const ledger = new InMemoryEffectLedger();
    const d = new SideEffectDispatcher({ ledger, owner: "w1" });
    let calls = 0;
    const { elapsedMs, heapMB } = await measure(async () => {
      for (let i = 0; i < N; i++) await d.dispatch({ key: `email:${i}`, type: "email" }, async () => ++calls);
    });
    expect(calls).toBe(N);
    expect(elapsedMs).toBeLessThan(TIME_BUDGET_MS);
    expect(heapMB).toBeLessThan(HEAP_BUDGET_MB);
  });

  it("retry: replaying a completed batch makes zero provider calls", async () => {
    const ledger = new InMemoryEffectLedger();
    const d = new SideEffectDispatcher({ ledger, owner: "w1" });
    for (let i = 0; i < N; i++) await d.dispatch({ key: `k:${i}`, type: "webhook" }, async () => i);
    let calls = 0;
    const { elapsedMs } = await measure(async () => {
      for (let i = 0; i < N; i++) await d.dispatch({ key: `k:${i}`, type: "webhook" }, async () => ++calls);
    });
    expect(calls).toBe(0);
    expect(elapsedMs).toBeLessThan(TIME_BUDGET_MS);
  });

  it("failure: a batch where every effect fails leaves no stuck claims and replays cleanly", async () => {
    const ledger = new InMemoryEffectLedger();
    const d = new SideEffectDispatcher({ ledger, owner: "w1" });
    for (let i = 0; i < 1_000; i++) {
      await expect(
        d.dispatch({ key: `f:${i}`, type: "email" }, async () => {
          throw new Error("provider down");
        }),
      ).rejects.toThrow();
    }
    const summary = summarizeEffectLedger(await ledger.list({ limit: 1_000 }), { now: new Date() });
    expect(summary.byStatus.in_progress ?? 0).toBe(0);
    expect(summary.awaitingReplay).toBe(1_000);
  });

  it("fencing: a stale owner cannot overwrite a newer claim under contention", async () => {
    const ledger = new InMemoryEffectLedger();
    const t0 = new Date("2026-01-01T00:00:00Z");
    await ledger.begin({ key: "k", type: "email", owner: "old", now: t0, leaseMs: 1_000 });
    const later = new Date(t0.getTime() + 5_000);
    const takeover = await ledger.begin({ key: "k", type: "email", owner: "new", now: later, leaseMs: 1_000 });
    expect(takeover.claimed).toBe(true);
    expect(await ledger.complete("k", "old", "stale", later)).toBe(false);
    expect(await ledger.complete("k", "new", "fresh", later)).toBe(true);
    expect((await ledger.get("k"))?.result).toBe("fresh");
  });

  it("checkpoints: a large batch persists confirmed and replays without calls", async () => {
    const store = new InMemoryCheckpointStore();
    const cp = new EffectCheckpointer(store);
    let calls = 0;
    const run = async () => ++calls;
    for (let i = 0; i < N; i++) await cp.execute({ key: `c:${i}`, run });
    const { elapsedMs } = await measure(async () => {
      for (let i = 0; i < N; i++) await cp.execute({ key: `c:${i}`, run });
    });
    expect(calls).toBe(N);
    expect(elapsedMs).toBeLessThan(TIME_BUDGET_MS);
  });

  it("cancellation: thousands of registered cleanups drain once, in order, within budget", async () => {
    const ac = new AbortController();
    const ran: number[] = [];
    const { result, elapsedMs } = await measure(() =>
      runCancellable(
        async (scope) => {
          for (let i = 0; i < N; i++) scope.onCleanup(`c${i}`, () => void ran.push(i));
          ac.abort();
          scope.throwIfCancelled();
        },
        { signal: ac.signal },
      ),
    );
    expect(result.status).toBe("cancelled");
    expect(ran).toHaveLength(N);
    expect(ran[0]).toBe(N - 1);
    expect(ran[N - 1]).toBe(0);
    expect(elapsedMs).toBeLessThan(TIME_BUDGET_MS);
  });
});
