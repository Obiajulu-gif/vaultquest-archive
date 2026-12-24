/**
 * Projection reconciliation reports (#1278).
 *
 * Builds an operator-facing report on top of `ProjectionReconciliationService`
 * (#1034) without changing that service's contract. The report adds:
 *
 * - a per-kind summary, drift ratio, and overall health verdict;
 * - per-record repair outcome, including repairs that failed after retries
 *   (the base service aborts the whole run on the first write error; here a
 *   failed repair is recorded and the run continues);
 * - a rollback plan captured from the cached state *before* any repair, so an
 *   applied run can be undone record by record;
 * - JSON and Markdown renderings for runbooks and incident tickets.
 *
 * Authorization: generating a dry-run report needs OPERATOR, ADMIN or SYSTEM.
 * Applying repairs (dryRun=false) and executing a rollback need ADMIN or SYSTEM.
 */

import {
  ProjectionReconciliationAuthorizationError,
  ProjectionReconciliationService,
  type CachedProjectionRecord,
  type ProjectionMismatchKind,
  type ReconcilerActor,
  type SourceStateRecord,
} from "./projectionReconciliation.js";

export type ReconciliationHealth = "HEALTHY" | "DRIFTED" | "CRITICAL";

export interface ReportEntry {
  key: string;
  kind: ProjectionMismatchKind;
  sourceVersion: number | null;
  cachedVersion: number | null;
  repairStatus: "NOT_ATTEMPTED" | "REPAIRED" | "FAILED";
  repairAttempts: number;
  repairError: string | null;
}

export type RollbackStep =
  | { key: string; action: "RESTORE"; previous: CachedProjectionRecord }
  | { key: string; action: "DELETE" };

export interface ReconciliationReport {
  reportId: string;
  projection: string;
  generatedAt: string;
  generatedBy: string;
  dryRun: boolean;
  alreadyProcessed: boolean;
  health: ReconciliationHealth;
  totals: {
    sourceRecords: number;
    cachedRecords: number;
    mismatches: number;
    repaired: number;
    repairFailures: number;
    driftRatio: number;
  };
  byKind: Record<ProjectionMismatchKind, number>;
  entries: ReportEntry[];
  /** Steps that undo the repairs this run applied. Empty for dry runs. */
  rollbackPlan: RollbackStep[];
}

export interface ReportPorts {
  listSource: () => Promise<SourceStateRecord[]>;
  listCached: () => Promise<CachedProjectionRecord[]>;
  upsertCached?: (record: SourceStateRecord) => Promise<void>;
  deleteCached?: (key: string) => Promise<void>;
}

export interface RollbackPorts {
  restoreCached: (record: CachedProjectionRecord) => Promise<void>;
  deleteCached: (key: string) => Promise<void>;
}

export interface ReportOptions {
  projection: string;
  dryRun?: boolean;
  idempotencyKey?: string;
  /** Read retries, passed through to the base service. Default 3. */
  maxReadAttempts?: number;
  /** Attempts per repair write before the entry is marked FAILED. Default 3. */
  maxRepairAttempts?: number;
  /** Drift ratio at or above which the run is CRITICAL. Default 0.1 (10%). */
  criticalDriftRatio?: number;
  now?: () => Date;
}

const READ_ROLES = new Set(["OPERATOR", "ADMIN", "SYSTEM"]);
const WRITE_ROLES = new Set(["ADMIN", "SYSTEM"]);

const EMPTY_BY_KIND = (): Record<ProjectionMismatchKind, number> => ({
  MISSING_PROJECTION: 0,
  STALE_PROJECTION: 0,
  VALUE_MISMATCH: 0,
  ORPHANED_PROJECTION: 0,
});

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ProjectionReconciliationReporter {
  private readonly reports = new Map<string, ReconciliationReport>();

  constructor(private readonly service = new ProjectionReconciliationService()) {}

  async generate(
    actor: ReconcilerActor,
    ports: ReportPorts,
    options: ReportOptions,
  ): Promise<ReconciliationReport> {
    const dryRun = options.dryRun !== false;
    if (!READ_ROLES.has(actor.role)) {
      throw new ProjectionReconciliationAuthorizationError(
        "Only operators, admins, or system may generate reconciliation reports",
      );
    }
    if (!dryRun && !WRITE_ROLES.has(actor.role)) {
      throw new ProjectionReconciliationAuthorizationError(
        "Only admins or system may apply reconciliation repairs",
      );
    }
    if (!options.projection?.trim()) {
      throw new Error("projection name is required");
    }

    const idemKey = options.idempotencyKey?.trim() || null;
    if (idemKey && this.reports.has(idemKey)) {
      return { ...this.reports.get(idemKey)!, alreadyProcessed: true };
    }

    const now = options.now ?? (() => new Date());
    const maxRepairAttempts = Math.max(1, options.maxRepairAttempts ?? 3);

    // Snapshot the cache before any write so the run can be rolled back.
    const preRepairCache = new Map<string, CachedProjectionRecord>();
    const attempts = new Map<string, number>();
    const failures = new Map<string, string>();

    const withRepairRetry = async (key: string, write: () => Promise<void>) => {
      let lastErr: unknown;
      for (let i = 1; i <= maxRepairAttempts; i++) {
        attempts.set(key, i);
        try {
          await write();
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      // Swallow so the base service keeps going; the entry is marked FAILED below.
      failures.set(key, errorMessage(lastErr));
    };

    const wrapped = {
      listSource: ports.listSource,
      listCached: async () => {
        const rows = await ports.listCached();
        preRepairCache.clear();
        for (const r of rows) preRepairCache.set(r.key, { ...r });
        return rows;
      },
      upsertCached: ports.upsertCached
        ? (record: SourceStateRecord) => withRepairRetry(record.key, () => ports.upsertCached!(record))
        : undefined,
      deleteCached: ports.deleteCached
        ? (key: string) => withRepairRetry(key, () => ports.deleteCached!(key))
        : undefined,
    };

    // Idempotency is handled here, not by the base service, so the report and
    // the run share one key without the base service short-circuiting.
    const base = await this.service.reconcile(actor, wrapped, {
      dryRun,
      maxAttempts: options.maxReadAttempts,
    });

    const byKind = EMPTY_BY_KIND();
    const rollbackPlan: RollbackStep[] = [];
    const entries: ReportEntry[] = base.mismatches.map((m) => {
      byKind[m.kind] += 1;
      const failed = failures.get(m.key) ?? null;
      const repairStatus: ReportEntry["repairStatus"] = !m.repaired
        ? "NOT_ATTEMPTED"
        : failed
          ? "FAILED"
          : "REPAIRED";
      if (repairStatus === "REPAIRED") {
        const previous = preRepairCache.get(m.key);
        rollbackPlan.push(
          previous ? { key: m.key, action: "RESTORE", previous } : { key: m.key, action: "DELETE" },
        );
      }
      return {
        key: m.key,
        kind: m.kind,
        sourceVersion: m.sourceVersion,
        cachedVersion: m.cachedVersion,
        repairStatus,
        repairAttempts: attempts.get(m.key) ?? 0,
        repairError: failed,
      };
    });

    const repaired = entries.filter((e) => e.repairStatus === "REPAIRED").length;
    const repairFailures = entries.filter((e) => e.repairStatus === "FAILED").length;
    const universe = new Set([...entries.map((e) => e.key), ...preRepairCache.keys()]).size;
    const denominator = Math.max(base.checkedSourceCount, universe, 1);
    const driftRatio = Number((base.mismatchCount / denominator).toFixed(4));
    const criticalAt = options.criticalDriftRatio ?? 0.1;

    let health: ReconciliationHealth = "HEALTHY";
    if (base.mismatchCount > 0) health = "DRIFTED";
    if (repairFailures > 0 || driftRatio >= criticalAt) health = "CRITICAL";
    // Fully repaired drift below the threshold is reported as DRIFTED: the
    // cache was wrong, and that is worth recording even though it is fixed now.

    const report: ReconciliationReport = {
      reportId: idemKey ?? `proj-report-${options.projection}-${now().getTime()}`,
      projection: options.projection,
      generatedAt: now().toISOString(),
      generatedBy: actor.id,
      dryRun,
      alreadyProcessed: false,
      health,
      totals: {
        sourceRecords: base.checkedSourceCount,
        cachedRecords: base.checkedCacheCount,
        mismatches: base.mismatchCount,
        repaired,
        repairFailures,
        driftRatio,
      },
      byKind,
      entries,
      rollbackPlan,
    };
    if (idemKey) this.reports.set(idemKey, report);
    return report;
  }

  /**
   * Undo the repairs a report applied. Each step is attempted independently;
   * the result lists the keys that could not be rolled back so the operator
   * can retry just those (calling again with the same report is safe: RESTORE
   * and DELETE are both idempotent writes).
   */
  async rollback(
    actor: ReconcilerActor,
    report: ReconciliationReport,
    ports: RollbackPorts,
  ): Promise<{ rolledBack: string[]; failed: Array<{ key: string; error: string }> }> {
    if (!WRITE_ROLES.has(actor.role)) {
      throw new ProjectionReconciliationAuthorizationError(
        "Only admins or system may roll back reconciliation repairs",
      );
    }
    const rolledBack: string[] = [];
    const failed: Array<{ key: string; error: string }> = [];
    for (const step of report.rollbackPlan) {
      try {
        if (step.action === "RESTORE") await ports.restoreCached(step.previous);
        else await ports.deleteCached(step.key);
        rolledBack.push(step.key);
      } catch (err) {
        failed.push({ key: step.key, error: errorMessage(err) });
      }
    }
    return { rolledBack, failed };
  }
}

export function renderReportMarkdown(report: ReconciliationReport): string {
  const lines = [
    `# Projection reconciliation: ${report.projection}`,
    "",
    `- Report: \`${report.reportId}\``,
    `- Generated: ${report.generatedAt} by \`${report.generatedBy}\``,
    `- Mode: ${report.dryRun ? "dry run (no writes)" : "repair"}`,
    `- Health: **${report.health}**`,
    `- Drift: ${report.totals.mismatches} of ${report.totals.sourceRecords} source records (${(report.totals.driftRatio * 100).toFixed(2)}%)`,
    `- Repaired: ${report.totals.repaired}, failed: ${report.totals.repairFailures}`,
    "",
    "| Kind | Count |",
    "| --- | --- |",
    ...Object.entries(report.byKind).map(([k, v]) => `| ${k} | ${v} |`),
  ];
  if (report.entries.length > 0) {
    lines.push(
      "",
      "| Key | Kind | Source v | Cached v | Repair | Error |",
      "| --- | --- | --- | --- | --- | --- |",
      ...report.entries.map(
        (e) =>
          `| ${e.key} | ${e.kind} | ${e.sourceVersion ?? "-"} | ${e.cachedVersion ?? "-"} | ${e.repairStatus} | ${(e.repairError ?? "").replace(/\|/g, "\\|")} |`,
      ),
    );
  }
  if (report.rollbackPlan.length > 0) {
    lines.push("", `Rollback plan: ${report.rollbackPlan.length} step(s) available.`);
  }
  return lines.join("\n") + "\n";
}
