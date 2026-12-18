import { hasPermission, type Role } from "../../../lib/rbac.js";

export interface RetentionVerifiableRecord {
  recordType: string;
  recordId: string;
  createdAt: Date;
  ttlMs: number;
  purgedOrRedacted: boolean;
}

export type RetentionViolationKind =
  | "RESIDUAL_EXPIRED_RECORD"
  | "HELD_RECORD_VIOLATION"
  | "PREMATURE_PURGE_VIOLATION";

export interface RetentionViolation {
  recordType: string;
  recordId: string;
  kind: RetentionViolationKind;
  detail: string;
}

export interface RetentionVerificationReport {
  runId: string;
  verifiedAt: string;
  alreadyProcessed: boolean;
  compliant: boolean;
  checkedCount: number;
  violationCount: number;
  violations: RetentionViolation[];
  rollbackRequired: boolean;
}

export class RetentionVerificationAuthorizationError extends Error {
  readonly code = "RETENTION_VERIFY_FORBIDDEN";
  constructor(message: string) {
    super(message);
    this.name = "RetentionVerificationAuthorizationError";
  }
}

export class RetentionVerificationValidationError extends Error {
  readonly code = "RETENTION_VERIFY_INVALID_INPUT";
  constructor(message: string) {
    super(message);
    this.name = "RetentionVerificationValidationError";
  }
}

/**
 * Audits post-sweep record state against retention TTLs and legal holds (#1231).
 */
export class RetentionEnforcementVerifier {
  private readonly cache = new Map<string, RetentionVerificationReport>();

  async verify(
    actor: { id: string; role: Role },
    ports: {
      fetchRecords: () => Promise<RetentionVerifiableRecord[]>;
      isHeld: (recordType: string, recordId: string, now: Date) => Promise<boolean>;
    },
    options: { now?: Date; idempotencyKey?: string; maxAttempts?: number } = {},
  ): Promise<RetentionVerificationReport> {
    if (!actor?.id?.trim() || !hasPermission([actor.role], "admin.audit.read")) {
      throw new RetentionVerificationAuthorizationError(
        "Maintainer audit permission is required to run retention enforcement verification",
      );
    }

    const idemKey = options.idempotencyKey?.trim() || null;
    if (idemKey && this.cache.has(idemKey)) {
      return { ...this.cache.get(idemKey)!, alreadyProcessed: true };
    }

    const now = options.now ?? new Date();
    const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    const records = await this.withRetry(() => ports.fetchRecords(), maxAttempts);

    const violations: RetentionViolation[] = [];
    for (const rec of records) {
      if (!rec.recordId?.trim() || !rec.recordType?.trim() || !Number.isFinite(rec.ttlMs) || rec.ttlMs <= 0) {
        throw new RetentionVerificationValidationError(
          `Invalid retention record metadata for "${rec.recordId ?? "unknown"}"`,
        );
      }

      const ageMs = now.getTime() - rec.createdAt.getTime();
      const expired = ageMs >= rec.ttlMs;
      const held = await this.withRetry(() => ports.isHeld(rec.recordType, rec.recordId, now), maxAttempts);

      if (held && rec.purgedOrRedacted) {
        violations.push({
          recordType: rec.recordType,
          recordId: rec.recordId,
          kind: "HELD_RECORD_VIOLATION",
          detail: "Record under active retention hold was purged or redacted.",
        });
      } else if (!expired && rec.purgedOrRedacted) {
        violations.push({
          recordType: rec.recordType,
          recordId: rec.recordId,
          kind: "PREMATURE_PURGE_VIOLATION",
          detail: "Active non-expired record was prematurely purged or redacted.",
        });
      } else if (expired && !held && !rec.purgedOrRedacted) {
        violations.push({
          recordType: rec.recordType,
          recordId: rec.recordId,
          kind: "RESIDUAL_EXPIRED_RECORD",
          detail: "Expired unheld record remained unredacted past retention TTL.",
        });
      }
    }

    violations.sort((a, b) => a.recordType.localeCompare(b.recordType) || a.recordId.localeCompare(b.recordId));

    const rollbackRequired = violations.some(
      (v) => v.kind === "HELD_RECORD_VIOLATION" || v.kind === "PREMATURE_PURGE_VIOLATION",
    );

    const report: RetentionVerificationReport = {
      runId: idemKey ?? `ret-ver-${now.getTime()}`,
      verifiedAt: now.toISOString(),
      alreadyProcessed: false,
      compliant: violations.length === 0,
      checkedCount: records.length,
      violationCount: violations.length,
      violations,
      rollbackRequired,
    };

    if (idemKey) this.cache.set(idemKey, report);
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
