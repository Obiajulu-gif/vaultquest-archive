/**
 * Checkpoint integrity and resume planning for repair jobs (#1214).
 *
 * `ResumableRepairEngine` resumes whatever checkpoint it loads. A checkpoint
 * written by a crashed worker, edited by hand or truncated on disk can make a
 * resume skip records or run twice. These pure helpers decide, before any
 * repair runs, whether a checkpoint is trustworthy and what to do with it.
 *
 * Paths:
 *  - normal: a consistent paused/failed checkpoint -> `resume`.
 *  - failure: broken stats, unknown phase or bad timestamps -> `refuse` with
 *    every issue listed, so an operator can fix or restart the job.
 *  - retry: a completed or cancelled job -> `noop` (resuming twice is safe).
 *  - authorization: only `admin`/`operator` roles may plan a mutating resume;
 *    other roles may inspect but get `refuse` for resume.
 *
 * Edge cases and recovery:
 *  - A `running` checkpoint that was updated recently belongs to a live worker,
 *    so resuming is refused (`ACTIVE_WORKER`). Once it is older than
 *    `staleAfterMs` the worker is presumed crashed and the job is adopted.
 *  - Nothing here writes: to recover from a refused checkpoint, start a new job
 *    (a repair is idempotent per record) or correct the checkpoint file.
 */
import { REPAIR_PHASES, type RepairCheckpoint } from "./resumableRepairJob.js";

export type CheckpointIssueCode =
  | "UNKNOWN_PHASE"
  | "NEGATIVE_COUNT"
  | "BREAKDOWN_MISMATCH"
  | "OUTCOMES_EXCEED_SCANNED"
  | "BAD_TIMESTAMP"
  | "STATUS_CONFLICT";

export interface CheckpointIssue {
  code: CheckpointIssueCode;
  detail: string;
}

export type ResumeAction = "resume" | "noop" | "refuse";

export interface ResumePlan {
  action: ResumeAction;
  reason: string;
  issues: CheckpointIssue[];
}

export const DEFAULT_STALE_AFTER_MS = 15 * 60_000;
const MUTATING_ROLES = new Set(["admin", "operator"]);

export function inspectCheckpoint(cp: RepairCheckpoint): CheckpointIssue[] {
  const issues: CheckpointIssue[] = [];
  if (!REPAIR_PHASES.includes(cp.currentPhase)) {
    issues.push({ code: "UNKNOWN_PHASE", detail: `phase "${String(cp.currentPhase)}"` });
  }

  const { scannedCount, repairedCount, failedCount, phaseBreakdown } = cp.stats;
  for (const [name, value] of Object.entries({ scannedCount, repairedCount, failedCount })) {
    if (!Number.isInteger(value) || value < 0) issues.push({ code: "NEGATIVE_COUNT", detail: `${name}=${value}` });
  }
  if (repairedCount + failedCount > scannedCount) {
    issues.push({ code: "OUTCOMES_EXCEED_SCANNED", detail: `${repairedCount}+${failedCount}>${scannedCount}` });
  }
  const sum = REPAIR_PHASES.reduce((n, p) => n + (phaseBreakdown?.[p]?.scanned ?? 0), 0);
  if (sum !== scannedCount) {
    issues.push({ code: "BREAKDOWN_MISMATCH", detail: `phases sum to ${sum}, total is ${scannedCount}` });
  }

  for (const key of ["createdAt", "updatedAt"] as const) {
    if (Number.isNaN(Date.parse(cp[key]))) issues.push({ code: "BAD_TIMESTAMP", detail: key });
  }
  if (cp.status === "completed" && !cp.completedAt) {
    issues.push({ code: "STATUS_CONFLICT", detail: "completed without completedAt" });
  }
  return issues;
}

export function planResume(
  cp: RepairCheckpoint,
  opts: { role: string; now?: Date; staleAfterMs?: number },
): ResumePlan {
  if (!MUTATING_ROLES.has(opts.role)) {
    return { action: "refuse", reason: `role "${opts.role}" cannot resume repair jobs`, issues: [] };
  }
  if (cp.status === "completed" || cp.status === "cancelled") {
    return { action: "noop", reason: `job already ${cp.status}`, issues: [] };
  }
  const issues = inspectCheckpoint(cp);
  if (issues.length > 0) {
    return { action: "refuse", reason: "checkpoint failed integrity checks", issues };
  }
  if (cp.status === "running") {
    const age = (opts.now ?? new Date()).getTime() - Date.parse(cp.updatedAt);
    if (age < (opts.staleAfterMs ?? DEFAULT_STALE_AFTER_MS)) {
      return { action: "refuse", reason: "ACTIVE_WORKER: checkpoint was updated recently", issues: [] };
    }
    return { action: "resume", reason: "running checkpoint is stale; adopting the job", issues: [] };
  }
  return { action: "resume", reason: `resuming ${cp.status} job from phase ${cp.currentPhase}`, issues: [] };
}
