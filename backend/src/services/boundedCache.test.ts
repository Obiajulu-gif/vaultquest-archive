import { describe, expect, it } from "vitest";
import { BoundedCache } from "./boundedCache.js";

describe("BoundedCache", () => {
  it("evicts the least-recently-used entry when full", () => {
    const cache = new BoundedCache<number>(2);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.get("a");
    cache.set("c", 3);

    expect(cache.size).toBe(2);
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });

  it("invalidates only keys with the requested prefix", () => {
    const cache = new BoundedCache<string>(10);
    cache.set("saved-pools:alice", "a");
    cache.set("saved-pools:alice:count", "ac");
    cache.set("saved-pools:bob", "b");

    expect(cache.invalidate("saved-pools:alice")).toBe(2);
    expect(cache.get("saved-pools:bob")).toBe("b");
    expect(cache.get("saved-pools:alice")).toBeUndefined();
  });

  it("returns zero when nothing matches and clears safely", () => {
    const cache = new BoundedCache<number>(2);
    cache.set("a", 1);
    expect(cache.invalidate("missing")).toBe(0);
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it("rejects invalid capacity", () => {
    expect(() => new BoundedCache(0)).toThrow("positive integer");
  });
});
