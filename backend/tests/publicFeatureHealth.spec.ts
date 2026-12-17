import { describe, expect, it } from "vitest";
import { derivePublicFeatureHealth } from "../src/services/publicFeatureHealth.js";
import type { DependencyHealthStatus, DependencyName } from "../src/services/degradedModeService.js";

// #1229 - dependency-aware public health status.

function deps(overrides: Partial<Record<DependencyName, DependencyHealthStatus>> = {}) {
  const all: Record<DependencyName, DependencyHealthStatus> = {
    database: "healthy",
    soroban_rpc: "healthy",
    redis_cache: "healthy",
    indexer: "healthy",
    ...overrides,
  };
  return Object.fromEntries(Object.entries(all).map(([k, status]) => [k, { status }])) as Record<
    DependencyName,
    { status: DependencyHealthStatus }
  >;
}

describe("public feature health (#1229)", () => {
  it("normal: everything healthy is operational with no retry hint", () => {
    const h = derivePublicFeatureHealth(deps());
    expect(h.overall).toBe("operational");
    expect(Object.values(h.features).every((s) => s === "operational")).toBe(true);
    expect(h.retryAfterSeconds).toBeUndefined();
  });

  it("failure: RPC down makes writes unavailable but views stay up", () => {
    const h = derivePublicFeatureHealth(deps({ soroban_rpc: "unavailable" }));
    expect(h.features).toMatchObject({
      deposits: "unavailable",
      withdrawals: "unavailable",
      claims: "unavailable",
      views: "operational",
    });
    expect(h.overall).toBe("unavailable");
  });

  it("failure: database down takes every feature down", () => {
    const h = derivePublicFeatureHealth(deps({ database: "unavailable" }));
    expect(Object.values(h.features).every((s) => s === "unavailable")).toBe(true);
  });

  it("degraded soft dependencies degrade, not disable, a feature", () => {
    const h = derivePublicFeatureHealth(deps({ indexer: "degraded", redis_cache: "unavailable" }));
    expect(h.features.deposits).toBe("degraded");
    expect(h.features.claims).toBe("degraded");
    expect(h.features.views).toBe("degraded");
    expect(h.overall).toBe("degraded");
  });

  it("retry: impaired states carry a retry hint, overridable", () => {
    expect(derivePublicFeatureHealth(deps({ indexer: "degraded" })).retryAfterSeconds).toBe(30);
    expect(derivePublicFeatureHealth(deps({ indexer: "degraded" }), { retryAfterSeconds: 90 }).retryAfterSeconds).toBe(90);
  });

  it("fails safe: a missing dependency is treated as unavailable", () => {
    const partial = { database: { status: "healthy" as const } };
    expect(derivePublicFeatureHealth(partial).features.deposits).toBe("unavailable");
  });

  it("authorization: the public shape never contains dependency names or reasons", () => {
    const h = derivePublicFeatureHealth(deps({ soroban_rpc: "unavailable", indexer: "degraded" }));
    const json = JSON.stringify(h);
    for (const name of ["database", "soroban_rpc", "redis_cache", "indexer"]) {
      expect(json).not.toContain(name);
    }
  });
});
