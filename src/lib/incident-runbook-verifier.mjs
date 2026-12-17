// SPDX-License-Identifier: MIT

/**
 * Incident Runbook Verification Engine (#1296).
 *
 * Provides executable verification for both:
 *  1. Runbook document integrity (single-pass Markdown parser validating
 *     required operational sections, script references, and file links).
 *  2. Live/simulated incident runbook procedures, including Stellar RPC
 *     `getHealth` + `getNetwork` invariants (retention window, ledger freshness,
 *     passphrase, protocol version) with bounded retry and LIFO rollback.
 *
 * Complexity:
 *  - verifyRunbookDocument: O(L + C) time (L = markdown lines, C = command refs), O(S + F) space
 *  - verifyStellarRpcRunbookProbe: O(1) time, O(1) space
 *  - IncidentRunbookVerifier.executeProcedure: O(P * R) time (P = steps, R = retries+1), O(P) space
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { STELLAR_NETWORK_PASSPHRASES } from "./service-boundary-drift.mjs";

export const RUNBOOK_ERROR_CODES = Object.freeze({
  UNAUTHORIZED: "RUNBOOK_VERIFICATION_UNAUTHORIZED",
  PRODUCTION_MUTATION_BLOCKED: "RUNBOOK_PRODUCTION_MUTATION_BLOCKED",
  MISSING_REQUIRED_SECTION: "RUNBOOK_MISSING_REQUIRED_SECTION",
  BROKEN_SCRIPT_REFERENCE: "RUNBOOK_BROKEN_SCRIPT_REFERENCE",
  BROKEN_FILE_LINK: "RUNBOOK_BROKEN_FILE_LINK",
  RPC_UNHEALTHY: "RUNBOOK_STELLAR_RPC_UNHEALTHY",
  RPC_LEDGER_STALE: "RUNBOOK_STELLAR_LEDGER_STALE",
  INDEXER_OUTSIDE_RETENTION_WINDOW: "RUNBOOK_INDEXER_OUTSIDE_RETENTION",
  INDEXER_LAG_EXCEEDED: "RUNBOOK_INDEXER_LAG_EXCEEDED",
  PASSPHRASE_MISMATCH: "RUNBOOK_PASSPHRASE_MISMATCH",
  PROTOCOL_VERSION_TOO_LOW: "RUNBOOK_PROTOCOL_VERSION_TOO_LOW",
  STEP_EXECUTION_FAILED: "RUNBOOK_STEP_EXECUTION_FAILED",
  STEP_ASSERTION_FAILED: "RUNBOOK_STEP_ASSERTION_FAILED",
});

export class RunbookAuthorizationError extends Error {
  constructor(message, code = RUNBOOK_ERROR_CODES.UNAUTHORIZED) {
    super(message);
    this.name = "RunbookAuthorizationError";
    this.code = code;
    this.statusCode = 403;
  }
}

const DOC_VERIFY_ROLES = new Set(["incident_commander", "service_owner", "admin", "operator", "auditor"]);
const EXEC_ROLES = new Set(["incident_commander", "service_owner", "admin", "operator"]);

export const INCIDENT_DRILL_REQUIRED_SECTIONS = Object.freeze([
  "scenario",
  "recovery",
  "verification",
  "rollback",
  "escalation",
]);

function authorizeOperator(operator, allowedRoles, requiredScope) {
  if (!operator || typeof operator.id !== "string" || !operator.id.trim()) {
    throw new RunbookAuthorizationError("Authenticated operator identity is required.");
  }
  const role = typeof operator.role === "string" ? operator.role.toLowerCase() : "";
  const hasScope = Array.isArray(operator.scopes) && operator.scopes.includes(requiredScope);
  if (!allowedRoles.has(role) && !hasScope) {
    throw new RunbookAuthorizationError(
      `Operator '${operator.id}' with role '${role || "none"}' lacks permission (${requiredScope}).`,
    );
  }
}

// ─── 1. Single-Pass Markdown Runbook Verifier (O(L) time, O(S + F) space) ───

const NPM_RUN_RE = /\b(?:npm|pnpm)\s+run\s+([a-zA-Z0-9:_-]+)/g;
const MD_LINK_RE = /\[[^\]]+\]\(([^)]+)\)/g;

/**
 * Verifies a Markdown runbook's required operational sections, referenced
 * npm/pnpm scripts, and relative file links in a single linear pass.
 */
export function verifyRunbookDocument({
  name,
  content,
  requiredSections = INCIDENT_DRILL_REQUIRED_SECTIONS,
  availableScripts = null,
  baseDir = null,
}) {
  if (typeof content !== "string" || content.trim().length === 0) {
    return {
      name,
      passed: false,
      headingsFound: 0,
      scriptsChecked: 0,
      linksChecked: 0,
      findings: [
        {
          code: RUNBOOK_ERROR_CODES.MISSING_REQUIRED_SECTION,
          severity: "critical",
          message: `Runbook '${name}' is empty or unreadable`,
        },
      ],
    };
  }

  const lines = content.split(/\r?\n/);
  const headingsLower = [];
  const findings = [];
  let inCodeFence = false;
  let scriptsChecked = 0;
  let linksChecked = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }

    if (!inCodeFence && trimmed.startsWith("#")) {
      const heading = trimmed.replace(/^#+\s*/, "").toLowerCase();
      headingsLower.push(heading);
    }

    // Check referenced npm/pnpm scripts against known package.json scripts (O(1) Set lookup).
    if (availableScripts instanceof Set) {
      NPM_RUN_RE.lastIndex = 0;
      let m;
      while ((m = NPM_RUN_RE.exec(line)) !== null) {
        scriptsChecked += 1;
        const scriptName = m[1];
        if (!availableScripts.has(scriptName)) {
          findings.push({
            code: RUNBOOK_ERROR_CODES.BROKEN_SCRIPT_REFERENCE,
            severity: "high",
            line: i + 1,
            reference: scriptName,
            message: `Referenced script '${scriptName}' does not exist in package manifests`,
          });
        }
      }
    }

    // Check relative file links outside code fences.
    if (!inCodeFence && baseDir) {
      MD_LINK_RE.lastIndex = 0;
      let linkMatch;
      while ((linkMatch = MD_LINK_RE.exec(line)) !== null) {
        const rawHref = linkMatch[1].trim();
        if (!rawHref || rawHref.startsWith("#") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawHref)) {
          continue;
        }
        linksChecked += 1;
        const cleanPath = rawHref.split("#")[0].split("?")[0];
        if (cleanPath && !existsSync(resolve(baseDir, cleanPath))) {
          findings.push({
            code: RUNBOOK_ERROR_CODES.BROKEN_FILE_LINK,
            severity: "medium",
            line: i + 1,
            reference: rawHref,
            message: `Relative link '${rawHref}' does not resolve to an existing file`,
          });
        }
      }
    }
  }

  for (const required of requiredSections) {
    const needle = required.toLowerCase();
    const present = headingsLower.some((h) => h.includes(needle));
    if (!present) {
      findings.push({
        code: RUNBOOK_ERROR_CODES.MISSING_REQUIRED_SECTION,
        severity: "critical",
        section: required,
        message: `Runbook '${name}' is missing required section matching '${required}'`,
      });
    }
  }

  return {
    name,
    passed: findings.length === 0,
    headingsFound: headingsLower.length,
    scriptsChecked,
    linksChecked,
    findings,
  };
}

// ─── 2. Stellar RPC Health & Retention Probe Verifier (O(1) time, O(1) space) ─

/**
 * Validates Stellar RPC `getHealth` and `getNetwork` responses against
 * official Stellar RPC JSON-RPC 2.0 invariants and VaultQuest indexer safety limits.
 */
export function verifyStellarRpcRunbookProbe({
  health,
  network,
  expectedPassphrase = STELLAR_NETWORK_PASSPHRASES.testnet,
  minProtocolVersion = 21,
  maxLedgerAgeSeconds = 60,
  indexerLedger = null,
  maxIndexerLag = 10,
  nowUnixSeconds = Math.floor(Date.now() / 1000),
}) {
  const issues = [];

  if (!health || health.status !== "healthy") {
    issues.push({
      code: RUNBOOK_ERROR_CODES.RPC_UNHEALTHY,
      message: `Stellar RPC getHealth status is '${health?.status ?? "missing"}' (expected 'healthy')`,
    });
  } else {
    const latest = Number(health.latestLedger);
    const oldest = Number(health.oldestLedger);
    const retention = Number(health.ledgerRetentionWindow);
    const closeTime = Number(health.latestLedgerCloseTime);

    if (
      !Number.isInteger(latest) ||
      !Number.isInteger(oldest) ||
      latest < oldest ||
      !Number.isInteger(retention) ||
      retention < 1 ||
      latest - oldest + 1 > retention
    ) {
      issues.push({
        code: RUNBOOK_ERROR_CODES.RPC_UNHEALTHY,
        message: "Stellar RPC getHealth returned inconsistent latestLedger/oldestLedger/ledgerRetentionWindow",
      });
    }

    if (Number.isFinite(closeTime) && closeTime > 0) {
      const ageSec = nowUnixSeconds - closeTime;
      if (ageSec > maxLedgerAgeSeconds) {
        issues.push({
          code: RUNBOOK_ERROR_CODES.RPC_LEDGER_STALE,
          message: `Stellar RPC latestLedgerCloseTime is ${ageSec}s old (limit ${maxLedgerAgeSeconds}s)`,
        });
      }
    }

    if (typeof indexerLedger === "number" && Number.isInteger(latest) && Number.isInteger(oldest)) {
      if (indexerLedger < oldest) {
        issues.push({
          code: RUNBOOK_ERROR_CODES.INDEXER_OUTSIDE_RETENTION_WINDOW,
          message: `Indexer cursor (${indexerLedger}) fell behind Stellar RPC oldestLedger (${oldest}); backfill from archive required`,
        });
      } else if (latest - indexerLedger > maxIndexerLag) {
        issues.push({
          code: RUNBOOK_ERROR_CODES.INDEXER_LAG_EXCEEDED,
          message: `Indexer lag is ${latest - indexerLedger} ledgers (limit ${maxIndexerLag})`,
        });
      }
    }
  }

  if (network) {
    if (expectedPassphrase && network.passphrase !== expectedPassphrase) {
      issues.push({
        code: RUNBOOK_ERROR_CODES.PASSPHRASE_MISMATCH,
        message: `Stellar RPC getNetwork passphrase '${network.passphrase}' does not match expected '${expectedPassphrase}'`,
      });
    }
    if (typeof network.protocolVersion === "number" && network.protocolVersion < minProtocolVersion) {
      issues.push({
        code: RUNBOOK_ERROR_CODES.PROTOCOL_VERSION_TOO_LOW,
        message: `Stellar protocolVersion ${network.protocolVersion} is below minimum ${minProtocolVersion}`,
      });
    }
  }

  return { passed: issues.length === 0, issues };
}

// ─── 3. Executable Incident Runbook Procedure Verifier ───────────────────────

async function runStepWithRetry(fn, maxRetries, retryDelayMs) {
  let attempt = 0;
  while (true) {
    try {
      const output = await fn();
      return { output, retriesUsed: attempt };
    } catch (err) {
      if (err?.retryable === true && attempt < maxRetries) {
        attempt += 1;
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs * Math.pow(2, attempt - 1)));
        }
        continue;
      }
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retriesUsed: attempt });
    }
  }
}

export class IncidentRunbookVerifier {
  constructor({ maxRetries = 2, retryDelayMs = 10, nowFn = () => new Date() } = {}) {
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
    this.nowFn = nowFn;
    this.executionsById = new Map(); // O(1) idempotent execution cache
  }

  /** Authorized document verification wrapper. */
  verifyDocuments({ operator, documents, availableScripts = null }) {
    authorizeOperator(operator, DOC_VERIFY_ROLES, "runbook:verify");
    const results = documents.map((doc) =>
      verifyRunbookDocument({
        ...doc,
        availableScripts: doc.availableScripts ?? availableScripts,
      }),
    );
    const passed = results.every((r) => r.passed);
    return {
      passed,
      operator: { id: operator.id, role: operator.role },
      timestamp: this.nowFn().toISOString(),
      totalDocuments: results.length,
      failedDocuments: results.filter((r) => !r.passed).length,
      results,
    };
  }

  /**
   * Execute an ordered incident runbook verification procedure with:
   *  - Operator RBAC + production mutation guard
   *  - O(1) idempotent deduplication by `executionId`
   *  - Bounded exponential-backoff retry for transient step errors
   *  - Automatic LIFO rollback of completed steps on failure
   */
  async executeProcedure({
    executionId,
    runbookId,
    operator,
    environment = "sandbox",
    mode = "dry_run",
    allowProductionReadOnly = false,
    forceRerun = false,
    steps = [],
  }) {
    authorizeOperator(operator, EXEC_ROLES, "runbook:execute");

    if (environment === "production" && mode !== "dry_run" && !allowProductionReadOnly) {
      throw new RunbookAuthorizationError(
        "Live incident runbook execution is blocked in production unless mode='dry_run' or allowProductionReadOnly=true.",
        RUNBOOK_ERROR_CODES.PRODUCTION_MUTATION_BLOCKED,
      );
    }

    if (executionId && !forceRerun && this.executionsById.has(executionId)) {
      return {
        ...structuredClone(this.executionsById.get(executionId)),
        deduplicatedRetry: true,
      };
    }

    const startedAt = this.nowFn().toISOString();
    const stepResults = [];
    const completedForRollback = [];
    let failed = false;
    let totalRetriesUsed = 0;

    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const stepStart = Date.now();
      try {
        const { output, retriesUsed } = await runStepWithRetry(
          () => step.execute({ mode, environment }),
          step.maxRetries ?? this.maxRetries,
          step.retryDelayMs ?? this.retryDelayMs,
        );
        totalRetriesUsed += retriesUsed;

        const assertionOk = typeof step.verify === "function" ? Boolean(await step.verify(output)) : true;
        if (!assertionOk) {
          stepResults.push({
            id: step.id,
            status: "failed",
            code: RUNBOOK_ERROR_CODES.STEP_ASSERTION_FAILED,
            retriesUsed,
            durationMs: Date.now() - stepStart,
            message: `Verification assertion failed for step '${step.id}'`,
          });
          completedForRollback.push({ step, output });
          failed = true;
          break;
        }

        stepResults.push({
          id: step.id,
          status: "passed",
          code: null,
          retriesUsed,
          durationMs: Date.now() - stepStart,
          message: step.description ?? "passed",
        });
        completedForRollback.push({ step, output });
      } catch (err) {
        const retriesUsed = err?.retriesUsed ?? 0;
        totalRetriesUsed += retriesUsed;
        stepResults.push({
          id: step.id,
          status: "failed",
          code: RUNBOOK_ERROR_CODES.STEP_EXECUTION_FAILED,
          retriesUsed,
          durationMs: Date.now() - stepStart,
          message: err instanceof Error ? err.message : String(err),
        });
        failed = true;
        break;
      }
    }

    // Automatic LIFO rollback when a step fails.
    const rollbackLog = [];
    let rollbackStatus = "not_needed";
    if (failed && completedForRollback.length > 0) {
      let anyRollbackFailed = false;
      for (let i = completedForRollback.length - 1; i >= 0; i -= 1) {
        const { step, output } = completedForRollback[i];
        if (typeof step.rollback !== "function") {
          rollbackLog.push({ stepId: step.id, status: "skipped" });
          continue;
        }
        try {
          await step.rollback({ output, mode, environment });
          rollbackLog.push({ stepId: step.id, status: "succeeded" });
        } catch (rbErr) {
          anyRollbackFailed = true;
          rollbackLog.push({
            stepId: step.id,
            status: "failed",
            error: rbErr instanceof Error ? rbErr.message : String(rbErr),
          });
        }
      }
      rollbackStatus = anyRollbackFailed ? "failed" : "succeeded";
    }

    const report = {
      executionId: executionId ?? null,
      runbookId,
      environment,
      mode,
      passed: !failed,
      deduplicatedRetry: false,
      operator: { id: operator.id, role: operator.role },
      startedAt,
      completedAt: this.nowFn().toISOString(),
      totalSteps: steps.length,
      retriesUsed: totalRetriesUsed,
      rollbackStatus,
      rollbackLog,
      steps: stepResults,
      reportDigest: createHash("sha256").update(JSON.stringify({ runbookId, stepResults, rollbackLog })).digest("hex"),
    };

    if (executionId) {
      this.executionsById.set(executionId, structuredClone(report));
    }
    return report;
  }
}
