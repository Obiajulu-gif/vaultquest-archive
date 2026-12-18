/**
 * Bounded cache with explicit invalidation and stale detection (#1177).
 *
 * - Bounded: at most `maxEntries` live entries; least-recently-used entries are
 *   evicted first, so memory cannot grow without limit under key churn.
 * - Stale detection: an entry is `fresh` for `ttlMs`, then `stale` (still
 *   servable as a fallback) for a further `maxStaleMs`, then dropped. It is also
 *   `stale` as soon as the source reports a newer version than the cached one.
 * - Invalidation: by key, tag or scope. Every invalidation bumps a generation
 *   counter, so a load that started before the invalidation cannot write its
 *   (now outdated) result back into the cache.
 * - Authorization: entries live in a `scope` (an actor id, or `PUBLIC_SCOPE`).
 *   Reads from another scope are a miss, never a leak. Invalidating another
 *   actor's scope, a tag or the whole cache needs `admin.recovery.write`.
 */

import { hasPermission, type Role } from "./rbac";

export const PUBLIC_SCOPE = "public";

export type CacheStatus = "fresh" | "stale" | "miss";
export type StaleReason = "ttl" | "version";

export interface BoundedCacheOptions {
  /** Upper bound on stored entries. Must be >= 1. */
  maxEntries: number;
  /** How long an entry counts as fresh. */
  ttlMs: number;
  /** How long past `ttlMs` a stale entry may still be served as a fallback. */
  maxStaleMs?: number;
  /** Injectable clock (ms since epoch) for deterministic tests. */
  now?: () => number;
}

export interface SetOptions {
  scope?: string;
  /** Monotonic source version (ledger sequence, row version, updatedAt ms...). */
  version?: number;
  tags?: readonly string[];
}

export interface CacheLookup<T> {
  status: CacheStatus;
  value?: T;
  ageMs?: number;
  version?: number;
  staleReason?: StaleReason;
}

export interface CacheActor {
  actorId: string;
  roles: readonly (Role | string)[];
}

export interface CacheStats {
  size: number;
  hits: number;
  staleHits: number;
  misses: number;
  evictions: number;
  invalidations: number;
}

export class CacheAuthorizationError extends Error {
  readonly code = "CACHE_INVALIDATION_FORBIDDEN";
  constructor(message: string) {
    super(message);
    this.name = "CacheAuthorizationError";
  }
}

interface Entry<T> {
  value: T;
  storedAt: number;
  version?: number;
  tags: readonly string[];
  scope: string;
}

const SEP = "\u0000";
const fullKey = (scope: string, key: string) => `${scope}${SEP}${key}`;

export class BoundedCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  /** Latest version the source has reported per (scope,key); survives eviction. */
  private readonly sourceVersions = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<T>>();
  private generation = 0;
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly maxStaleMs: number;
  private readonly now: () => number;
  private counters = { hits: 0, staleHits: 0, misses: 0, evictions: 0, invalidations: 0 };

  constructor(options: BoundedCacheOptions) {
    if (!Number.isInteger(options.maxEntries) || options.maxEntries < 1) {
      throw new RangeError("maxEntries must be a positive integer");
    }
    if (!(options.ttlMs >= 0)) throw new RangeError("ttlMs must be >= 0");
    if (options.maxStaleMs !== undefined && !(options.maxStaleMs >= 0)) {
      throw new RangeError("maxStaleMs must be >= 0");
    }
    this.maxEntries = options.maxEntries;
    this.ttlMs = options.ttlMs;
    this.maxStaleMs = options.maxStaleMs ?? 0;
    this.now = options.now ?? Date.now;
  }

  set(key: string, value: T, options: SetOptions = {}): void {
    const scope = options.scope ?? PUBLIC_SCOPE;
    const k = fullKey(scope, key);
    // Never let an older source version overwrite a newer cached one.
    const existing = this.entries.get(k);
    if (existing?.version !== undefined && options.version !== undefined && options.version < existing.version) {
      return;
    }
    this.entries.delete(k); // re-insert to mark most-recently-used
    this.entries.set(k, { value, storedAt: this.now(), version: options.version, tags: [...(options.tags ?? [])], scope });
    if (options.version !== undefined) {
      this.sourceVersions.set(k, Math.max(options.version, this.sourceVersions.get(k) ?? -Infinity));
    }
    this.evictOverflow();
  }

  /** Look up an entry and classify it as fresh, stale or missing. */
  get(key: string, options: { scope?: string; minVersion?: number } = {}): CacheLookup<T> {
    const k = fullKey(options.scope ?? PUBLIC_SCOPE, key);
    const entry = this.entries.get(k);
    if (!entry) {
      this.counters.misses++;
      return { status: "miss" };
    }
    const ageMs = Math.max(0, this.now() - entry.storedAt);
    if (ageMs > this.ttlMs + this.maxStaleMs) {
      this.entries.delete(k);
      this.counters.misses++;
      return { status: "miss" };
    }
    this.entries.delete(k);
    this.entries.set(k, entry); // LRU touch

    const knownSource = Math.max(this.sourceVersions.get(k) ?? -Infinity, options.minVersion ?? -Infinity);
    let staleReason: StaleReason | undefined;
    if (entry.version !== undefined && knownSource > entry.version) staleReason = "version";
    else if (entry.version === undefined && options.minVersion !== undefined) staleReason = "version";
    else if (ageMs > this.ttlMs) staleReason = "ttl";

    if (staleReason) {
      this.counters.staleHits++;
      return { status: "stale", value: entry.value, ageMs, version: entry.version, staleReason };
    }
    this.counters.hits++;
    return { status: "fresh", value: entry.value, ageMs, version: entry.version };
  }

  /** Record that the source of truth moved to `version`; cached copies below it become stale. */
  noteSourceVersion(key: string, version: number, scope: string = PUBLIC_SCOPE): void {
    const k = fullKey(scope, key);
    this.sourceVersions.set(k, Math.max(version, this.sourceVersions.get(k) ?? -Infinity));
  }

  /**
   * Return a fresh entry, or load it once (concurrent callers share the load).
   * A load that races with an invalidation returns its value but does not cache it.
   */
  async getOrLoad(key: string, loader: () => Promise<{ value: T; version?: number; tags?: readonly string[] }>, options: { scope?: string; minVersion?: number } = {}): Promise<T> {
    const scope = options.scope ?? PUBLIC_SCOPE;
    const hit = this.get(key, options);
    if (hit.status === "fresh") return hit.value as T;
    const k = fullKey(scope, key);
    const pending = this.inFlight.get(k);
    if (pending) return pending;
    const generationAtStart = this.generation;
    const load = (async () => {
      try {
        const result = await loader();
        if (this.generation === generationAtStart) {
          this.set(key, result.value, { scope, version: result.version, tags: result.tags });
        }
        return result.value;
      } finally {
        this.inFlight.delete(k);
      }
    })();
    this.inFlight.set(k, load);
    return load;
  }

  invalidate(key: string, actor: CacheActor, scope: string = actor.actorId): boolean {
    this.assertCanInvalidate(actor, scope);
    return this.dropWhere((entry, k) => k === fullKey(scope, key));
  }

  /** Drop everything in a scope. Actors may clear their own scope. */
  invalidateScope(scope: string, actor: CacheActor): number {
    this.assertCanInvalidate(actor, scope);
    return this.countDropped((entry) => entry.scope === scope);
  }

  /** Drop every entry carrying `tag`, across scopes. Maintainer-only. */
  invalidateTag(tag: string, actor: CacheActor): number {
    this.assertCanInvalidate(actor, null);
    return this.countDropped((entry) => entry.tags.includes(tag));
  }

  /** Drop everything (rollback lever). Maintainer-only. */
  clear(actor: CacheActor): number {
    this.assertCanInvalidate(actor, null);
    return this.countDropped(() => true);
  }

  stats(): CacheStats {
    return { size: this.entries.size, ...this.counters };
  }

  private assertCanInvalidate(actor: CacheActor, scope: string | null): void {
    if (hasPermission(actor.roles, "admin.recovery.write")) return;
    if (scope !== null && scope === actor.actorId && hasPermission(actor.roles, "own.data.write")) return;
    throw new CacheAuthorizationError(
      scope === null
        ? "Cross-scope cache invalidation requires admin.recovery.write."
        : `Actor ${actor.actorId} may not invalidate cache scope ${scope}.`,
    );
  }

  private countDropped(predicate: (entry: Entry<T>, k: string) => boolean): number {
    let dropped = 0;
    for (const [k, entry] of this.entries) {
      if (predicate(entry, k)) {
        this.entries.delete(k);
        dropped++;
      }
    }
    this.generation++;
    this.counters.invalidations += dropped;
    return dropped;
  }

  private dropWhere(predicate: (entry: Entry<T>, k: string) => boolean): boolean {
    return this.countDropped(predicate) > 0;
  }

  private evictOverflow(): void {
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
      this.counters.evictions++;
    }
    // Keep the version index bounded too: forget versions for keys no longer cached
    // once it grows well past the entry bound.
    if (this.sourceVersions.size > this.maxEntries * 4) {
      for (const k of this.sourceVersions.keys()) {
        if (!this.entries.has(k)) this.sourceVersions.delete(k);
        if (this.sourceVersions.size <= this.maxEntries * 2) break;
      }
    }
  }
}
