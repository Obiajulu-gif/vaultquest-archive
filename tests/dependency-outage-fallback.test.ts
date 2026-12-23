import { describe, expect, it, vi } from "vitest";
import { BoundedCache } from "../lib/bounded-cache";
import {
  callWithDependencyFallback,
  DependencyCircuit,
  DependencyUnavailableError,
  evaluateDegradedMode,
  fallbackAction,
  FallbackAuthorizationError,
} from "../lib/degraded-fallback";

function harness() {
  let t = 0;
  const now = () => t;
  const circuit = new DependencyCircuit("soroban-rpc", { failureThreshold: 3, cooldownMs: 1_000, now });
  const cache = new BoundedCache<number>({ maxEntries: 10, ttlMs: 100, maxStaleMs: 10_000, now });
  const sleep = vi.fn(async (_ms: number) => {});
  return { circuit, cache, sleep, advance: (ms: number) => { t += ms; } };
}

const down = () => Promise.reject(new Error("ECONNREFUSED"));

describe("dependency outage fallback (#1215)", () => {
  it("normal path: returns live data and refreshes the fallback cache", async () => {
    const { circuit, cache, sleep } = harness();
    const result = await callWithDependencyFallback(async () => 42, {
      circuit, kind: "read", authorize: () => true, sleep, fallback: { cache, key: "tvl" },
    });
    expect(result).toMatchObject({ value: 42, source: "live", stale: false, attempts: 1 });
    expect(result.dependency.state).toBe("healthy");
    expect(cache.get("tvl").value).toBe(42);
  });

  it("retry path: retries transient failures with exponential backoff, then succeeds", async () => {
    const { circuit, sleep } = harness();
    const live = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce(7);
    const events: unknown[] = [];
    const result = await callWithDependencyFallback(live, {
      circuit, kind: "read", authorize: () => true, sleep, retry: { attempts: 3, baseDelayMs: 50 }, onEvent: (e) => events.push(e),
    });
    expect(result).toMatchObject({ value: 7, source: "live", attempts: 2 });
    expect(sleep).toHaveBeenCalledWith(50);
    expect(events).toEqual([{ type: "retry", dependency: "soroban-rpc", attempt: 1, delayMs: 50 }]);
    expect(circuit.state).toBe("closed");
  });

  it("does not retry non-retryable errors and does not trip the breaker", async () => {
    const { circuit, sleep } = harness();
    const live = vi.fn().mockRejectedValue(new TypeError("bad input"));
    await expect(callWithDependencyFallback(live, {
      circuit, kind: "read", authorize: () => true, sleep, isRetryable: (e) => !(e instanceof TypeError),
    })).rejects.toThrow(TypeError);
    expect(live).toHaveBeenCalledTimes(1);
    expect(circuit.snapshot().state).toBe("healthy");
  });

  it("failure path (read): serves last-known-good data flagged stale during an outage", async () => {
    const { circuit, cache, sleep, advance } = harness();
    cache.set("tvl", 100);
    advance(500); // past TTL, inside stale window
    const result = await callWithDependencyFallback(down, {
      circuit, kind: "read", authorize: () => true, sleep, fallback: { cache, key: "tvl" },
    });
    expect(result).toMatchObject({ value: 100, source: "fallback", stale: true, attempts: 3 });
    expect(result.dependency.state).toBe("unavailable");
    expect(circuit.state).toBe("open");
  });

  it("failure path (read, no cache): throws a retryable DependencyUnavailableError", async () => {
    const { circuit, cache, sleep } = harness();
    const error = await callWithDependencyFallback(down, {
      circuit, kind: "read", authorize: () => true, sleep, fallback: { cache, key: "missing" },
    }).catch((e) => e);
    expect(error).toBeInstanceOf(DependencyUnavailableError);
    expect(error).toMatchObject({ retryable: true, dependency: "soroban-rpc" });
    expect(error.retryAfterMs).toBe(1_000);
  });

  it("failure path (write): never uses the cache and fails with a retry hint", async () => {
    const { circuit, cache, sleep } = harness();
    cache.set("deposit", 1);
    await expect(callWithDependencyFallback(down, {
      circuit, kind: "write", authorize: () => true, sleep, fallback: { cache, key: "deposit" },
    })).rejects.toBeInstanceOf(DependencyUnavailableError);
  });

  it("short-circuits while open, then recovers through a half-open probe", async () => {
    const { circuit, cache, sleep, advance } = harness();
    cache.set("tvl", 1);
    await callWithDependencyFallback(down, { circuit, kind: "read", authorize: () => true, sleep, fallback: { cache, key: "tvl" } });
    expect(circuit.state).toBe("open");

    const live = vi.fn(async () => 2);
    const whileOpen = await callWithDependencyFallback(live, { circuit, kind: "read", authorize: () => true, sleep, fallback: { cache, key: "tvl" } });
    expect(live).not.toHaveBeenCalled();
    expect(whileOpen).toMatchObject({ source: "fallback", attempts: 0 });

    advance(1_000);
    expect(circuit.state).toBe("half-open");
    const recovered = await callWithDependencyFallback(live, { circuit, kind: "read", authorize: () => true, sleep, fallback: { cache, key: "tvl" } });
    expect(recovered).toMatchObject({ value: 2, source: "live" });
    expect(circuit.state).toBe("closed");
  });

  it("a failed half-open probe re-opens the circuit immediately", async () => {
    const { circuit, sleep, advance } = harness();
    for (let i = 0; i < 3; i++) circuit.recordFailure();
    advance(1_000);
    await expect(callWithDependencyFallback(down, { circuit, kind: "read", authorize: () => true, sleep })).rejects.toBeInstanceOf(DependencyUnavailableError);
    expect(circuit.state).toBe("open");
    expect(sleep).not.toHaveBeenCalled();
  });

  it("authorization path: denied callers get neither live nor cached data", async () => {
    const { circuit, cache, sleep } = harness();
    cache.set("tvl", 100);
    const live = vi.fn(async () => 1);
    await expect(callWithDependencyFallback(live, { circuit, kind: "read", authorize: async () => false, sleep, fallback: { cache, key: "tvl" } }))
      .rejects.toBeInstanceOf(FallbackAuthorizationError);
    expect(live).not.toHaveBeenCalled();
  });

  it("does not serve another actor's scoped fallback entry", async () => {
    const { circuit, cache, sleep } = harness();
    cache.set("portfolio", 999, { scope: "alice" });
    await expect(callWithDependencyFallback(down, { circuit, kind: "read", authorize: () => true, sleep, fallback: { cache, key: "portfolio", scope: "bob" } }))
      .rejects.toBeInstanceOf(DependencyUnavailableError);
  });

  it("preserves the existing degraded-mode contract", () => {
    const { circuit } = harness();
    for (let i = 0; i < 3; i++) circuit.recordFailure();
    const snapshot = circuit.snapshot("2026-01-01T00:00:00Z");
    expect(fallbackAction(snapshot.state, true)).toBe("block");
    const onTransition = vi.fn();
    evaluateDegradedMode([snapshot], { "soroban-rpc": "healthy" }, onTransition);
    expect(onTransition).toHaveBeenCalledWith({ dependency: "soroban-rpc", from: "healthy", to: "unavailable", at: "2026-01-01T00:00:00Z" });
  });
});
