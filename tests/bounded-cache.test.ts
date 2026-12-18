import { describe, expect, it } from "vitest";
import { BoundedCache, CacheAuthorizationError, PUBLIC_SCOPE } from "../lib/bounded-cache";

const user = (id: string) => ({ actorId: id, roles: ["user"] as const });
const maintainer = { actorId: "m1", roles: ["maintainer"] as const };

function setup(opts: Partial<{ maxEntries: number; ttlMs: number; maxStaleMs: number }> = {}) {
  let t = 1_000;
  const cache = new BoundedCache<string>({ maxEntries: 3, ttlMs: 100, maxStaleMs: 400, now: () => t, ...opts });
  return { cache, advance: (ms: number) => { t += ms; } };
}

describe("BoundedCache (#1177)", () => {
  describe("normal path", () => {
    it("serves fresh entries, then stale within the stale window, then misses", () => {
      const { cache, advance } = setup();
      cache.set("pool:1", "v1");
      expect(cache.get("pool:1")).toMatchObject({ status: "fresh", value: "v1" });
      advance(150);
      expect(cache.get("pool:1")).toMatchObject({ status: "stale", value: "v1", staleReason: "ttl" });
      advance(400);
      expect(cache.get("pool:1")).toEqual({ status: "miss" });
      expect(cache.stats()).toMatchObject({ hits: 1, staleHits: 1, misses: 1, size: 0 });
    });

    it("evicts least-recently-used entries beyond maxEntries", () => {
      const { cache } = setup();
      cache.set("a", "A"); cache.set("b", "B"); cache.set("c", "C");
      cache.get("a"); // touch a so b is now oldest
      cache.set("d", "D");
      expect(cache.get("b").status).toBe("miss");
      expect(cache.get("a").status).toBe("fresh");
      expect(cache.stats()).toMatchObject({ size: 3, evictions: 1 });
    });

    it("stays bounded under heavy key churn", () => {
      const { cache } = setup({ maxEntries: 50 });
      for (let i = 0; i < 10_000; i++) { cache.set(`k${i}`, "v", { version: i }); cache.noteSourceVersion(`k${i}`, i); }
      expect(cache.stats().size).toBe(50);
      expect(cache.get("k9999").status).toBe("fresh");
    });
  });

  describe("stale detection by version", () => {
    it("marks an entry stale once the source reports a newer version", () => {
      const { cache } = setup();
      cache.set("pool:1", "v5", { version: 5 });
      cache.noteSourceVersion("pool:1", 6);
      expect(cache.get("pool:1")).toMatchObject({ status: "stale", staleReason: "version", version: 5 });
      cache.set("pool:1", "v6", { version: 6 });
      expect(cache.get("pool:1")).toMatchObject({ status: "fresh", value: "v6" });
    });

    it("honours a caller-supplied minVersion and treats unversioned entries as stale", () => {
      const { cache } = setup();
      cache.set("a", "A", { version: 2 });
      cache.set("b", "B");
      expect(cache.get("a", { minVersion: 3 }).status).toBe("stale");
      expect(cache.get("a", { minVersion: 2 }).status).toBe("fresh");
      expect(cache.get("b", { minVersion: 1 }).status).toBe("stale");
    });

    it("never lets an older write overwrite a newer cached version", () => {
      const { cache } = setup();
      cache.set("a", "new", { version: 9 });
      cache.set("a", "old", { version: 4 });
      expect(cache.get("a").value).toBe("new");
    });
  });

  describe("failure and retry path (getOrLoad)", () => {
    it("coalesces concurrent loads and caches the result", async () => {
      const { cache } = setup();
      let calls = 0;
      const loader = async () => { calls++; await Promise.resolve(); return { value: "loaded", version: 1 }; };
      const results = await Promise.all([cache.getOrLoad("x", loader), cache.getOrLoad("x", loader), cache.getOrLoad("x", loader)]);
      expect(results).toEqual(["loaded", "loaded", "loaded"]);
      expect(calls).toBe(1);
      expect(cache.get("x").status).toBe("fresh");
    });

    it("does not cache a failed load, so the next call retries", async () => {
      const { cache } = setup();
      await expect(cache.getOrLoad("x", async () => { throw new Error("rpc down"); })).rejects.toThrow("rpc down");
      expect(cache.get("x").status).toBe("miss");
      await expect(cache.getOrLoad("x", async () => ({ value: "ok" }))).resolves.toBe("ok");
    });

    it("drops a load result that raced with an invalidation", async () => {
      const { cache } = setup();
      let release!: () => void;
      const pending = cache.getOrLoad("x", () => new Promise((resolve) => { release = () => resolve({ value: "pre-invalidation" }); }));
      cache.clear(maintainer);
      release();
      await expect(pending).resolves.toBe("pre-invalidation");
      expect(cache.get("x").status).toBe("miss");
    });
  });

  describe("authorization path", () => {
    it("isolates scopes so another actor cannot read a scoped entry", () => {
      const { cache } = setup();
      cache.set("portfolio", "alice-data", { scope: "alice" });
      expect(cache.get("portfolio", { scope: "bob" }).status).toBe("miss");
      expect(cache.get("portfolio").status).toBe("miss"); // not visible in public scope
      expect(cache.get("portfolio", { scope: "alice" }).value).toBe("alice-data");
    });

    it("lets an actor invalidate only their own scope", () => {
      const { cache } = setup();
      cache.set("p", "a", { scope: "alice" });
      cache.set("p", "b", { scope: "bob" });
      expect(() => cache.invalidate("p", user("alice"), "bob")).toThrow(CacheAuthorizationError);
      expect(cache.invalidate("p", user("alice"))).toBe(true);
      expect(cache.get("p", { scope: "bob" }).status).toBe("fresh");
      expect(() => cache.invalidateScope(PUBLIC_SCOPE, user("alice"))).toThrow(CacheAuthorizationError);
    });

    it("restricts tag and global invalidation to maintainers", () => {
      const { cache } = setup({ maxEntries: 10 });
      cache.set("a", "1", { tags: ["pool:7"] });
      cache.set("b", "2", { tags: ["pool:7"], scope: "alice" });
      cache.set("c", "3", { tags: ["pool:8"] });
      expect(() => cache.invalidateTag("pool:7", user("alice"))).toThrow(CacheAuthorizationError);
      expect(() => cache.clear({ actorId: "svc", roles: ["service"] })).toThrow(CacheAuthorizationError);
      expect(cache.invalidateTag("pool:7", maintainer)).toBe(2);
      expect(cache.get("c").status).toBe("fresh");
      expect(cache.clear(maintainer)).toBe(1);
    });
  });

  it("rejects invalid bounds", () => {
    expect(() => new BoundedCache({ maxEntries: 0, ttlMs: 1 })).toThrow(RangeError);
    expect(() => new BoundedCache({ maxEntries: 1, ttlMs: -1 })).toThrow(RangeError);
  });
});
