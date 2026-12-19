export type ProjectionMismatchKind =
  | "MISSING_PROJECTION"
  | "STALE_PROJECTION"
  | "VALUE_MISMATCH"
  | "ORPHANED_PROJECTION";

export interface SourceStateRecord {
  key: string;
  version: number;
  checksum: string;
  updatedAt: string;
  payload: Record<string, unknown>;
}

export interface CachedProjectionRecord {
  key: string;
  version: number;
  checksum: string;
  updatedAt: string;
}

export interface ProjectionMismatch {
  key: string;
  kind: ProjectionMismatchKind;
  sourceVersion: number | null;
  cachedVersion: number | null;
  repaired: boolean;
}

export interface ProjectionReconciliationReport {
  runId: string;
  dryRun: boolean;
  alreadyProcessed: boolean;
  checkedSourceCount: number;
  checkedCacheCount: number;
  mismatchCount: number;
  repairedCount: number;
  mismatches: ProjectionMismatch[];
}

export type ReconcilerRole = "USER" | "OPERATOR" | "ADMIN" | "SYSTEM";

export interface ReconcilerActor {
  id: string;
  role: ReconcilerRole;
}

export class ProjectionReconciliationValidationError extends Error {
  readonly code = "PROJECTION_RECONCILE_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "ProjectionReconciliationValidationError";
  }
}

export class ProjectionReconciliationAuthorizationError extends Error {
  readonly code = "PROJECTION_RECONCILE_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "ProjectionReconciliationAuthorizationError";
  }
}

export class ProjectionReconciliationService {
  private readonly runCache = new Map<string, ProjectionReconciliationReport>();

  async reconcile(
    actor: ReconcilerActor,
    ports: {
      listSource: () => Promise<SourceStateRecord[]>;
      listCached: () => Promise<CachedProjectionRecord[]>;
      upsertCached?: (record: SourceStateRecord) => Promise<void>;
      deleteCached?: (key: string) => Promise<void>;
    },
    options: { dryRun?: boolean; idempotencyKey?: string; maxAttempts?: number } = {},
  ): Promise<ProjectionReconciliationReport> {
    if (!["OPERATOR", "ADMIN", "SYSTEM"].includes(actor.role)) {
      throw new ProjectionReconciliationAuthorizationError(
        "Only operators, admins, or system may run projection reconciliation",
      );
    }
    const dryRun = options.dryRun !== false;
    const idemKey = options.idempotencyKey?.trim() || null;
    if (idemKey && this.runCache.has(idemKey)) {
      return { ...this.runCache.get(idemKey)!, alreadyProcessed: true };
    }

    const maxAttempts = options.maxAttempts ?? 3;
    const [sources, cached] = await this.withRetry(
      () => Promise.all([ports.listSource(), ports.listCached()]),
      maxAttempts,
    );

    const sourceByKey = new Map<string, SourceStateRecord>();
    for (const s of sources) {
      if (!s.key?.trim()) throw new ProjectionReconciliationValidationError("Source record key is required");
      sourceByKey.set(s.key, s);
    }

    const cacheByKey = new Map<string, CachedProjectionRecord>();
    for (const c of cached) {
      if (!c.key?.trim()) throw new ProjectionReconciliationValidationError("Cached record key is required");
      cacheByKey.set(c.key, c);
    }

    const mismatches: ProjectionMismatch[] = [];
    let repairedCount = 0;

    for (const [key, src] of [...sourceByKey.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const hit = cacheByKey.get(key);
      let kind: ProjectionMismatchKind | null = null;
      if (!hit) {
        kind = "MISSING_PROJECTION";
      } else if (hit.version < src.version) {
        kind = "STALE_PROJECTION";
      } else if (hit.checksum !== src.checksum) {
        kind = "VALUE_MISMATCH";
      }

      if (kind) {
        let repaired = false;
        if (!dryRun && ports.upsertCached) {
          await ports.upsertCached(src);
          repaired = true;
          repairedCount += 1;
        }
        mismatches.push({
          key,
          kind,
          sourceVersion: src.version,
          cachedVersion: hit?.version ?? null,
          repaired,
        });
      }
    }

    for (const [key, hit] of [...cacheByKey.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!sourceByKey.has(key)) {
        let repaired = false;
        if (!dryRun && ports.deleteCached) {
          await ports.deleteCached(key);
          repaired = true;
          repairedCount += 1;
        }
        mismatches.push({
          key,
          kind: "ORPHANED_PROJECTION",
          sourceVersion: null,
          cachedVersion: hit.version,
          repaired,
        });
      }
    }

    const report: ProjectionReconciliationReport = {
      runId: idemKey ?? `proj-rec-${Date.now()}`,
      dryRun,
      alreadyProcessed: false,
      checkedSourceCount: sources.length,
      checkedCacheCount: cached.length,
      mismatchCount: mismatches.length,
      repairedCount,
      mismatches,
    };
    if (idemKey) this.runCache.set(idemKey, report);
    return report;
  }

  private async withRetry<T>(fn: () => Promise<T>, maxAttempts: number): Promise<T> {
    let lastErr: unknown;
    for (let i = 1; i <= maxAttempts; i++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }
}
