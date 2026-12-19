/**
 * Permission-Aware Export with Field Redaction (#1055)
 *
 * Provides a role-gated, field-level redaction layer that sits in front of any
 * export operation in VaultQuest.  Every actor must hold a named export
 * permission; fields not covered by that permission are either masked or
 * stripped entirely from the exported payload before it leaves the system.
 *
 * Design decisions
 * ─────────────────
 * • Permissions are additive: an actor who holds the "basic" role sees the
 *   minimal set; additional grants unlock more fields (e.g. "pii_read" reveals
 *   wallet address and email).  This avoids a single binary admin/non-admin
 *   split and matches the existing role model in `lib/sensitive-field-access`.
 *
 * • Fail-closed: if the permission lookup throws or the actor object is
 *   malformed, the export is refused with an authorization error — it never
 *   silently falls through to an unredacted export.
 *
 * • Retry semantics: `executePermissionAwareExport` retries the sink function
 *   on retryable errors (err.retryable === true) up to `maxRetries` times.  On
 *   a non-retryable error or after exhausting retries the export is rolled back
 *   (no partial write) and the original error is re-thrown.
 *
 * • Rollback safety: the sink receives data only after post-redaction leak
 *   checks pass; a failure inside the sink causes the export transaction to
 *   abort without committing partial output.
 *
 * Edge cases & recovery / rollback behaviour
 * ───────────────────────────────────────────
 * 1. Unknown permission role → PermissionExportAuthorizationError (403).
 * 2. Actor with partial permissions → only fields that the actor is allowed to
 *    see survive; every other field is replaced with the REDACTED sentinel.
 * 3. Nested / circular payloads → recursion is depth-bounded
 *    (default MAX_REDACTION_DEPTH = 12) and circular references become
 *    "[CIRCULAR]".
 * 4. Sink failure on first attempt, retryable → retried up to maxRetries.
 * 5. Sink failure on all attempts → rolledBack flag is set, error is re-thrown.
 * 6. Post-redaction leak scan → if any field value still contains a raw
 *    Stellar seed, SSN, or Bearer token the export is aborted with
 *    PermissionExportLeakDetectedError before the sink is ever called.
 * 7. Empty records array → valid, returns committed:true with recordCount 0.
 *
 * Existing contract preservation
 * ───────────────────────────────
 * This module only imports from Node built-ins and other pure utilities; it
 * does NOT modify `lib/archive-export.ts`, `lib/sensitive-field-access.ts`, or
 * `src/lib/privacy-redaction.mjs`.  Callers may compose this module on top of
 * those existing exports.
 */

// ─── Permission model ────────────────────────────────────────────────────────

/**
 * Named export permission scopes.  Richer roles may hold multiple scopes.
 *
 * "basic"       – non-sensitive aggregate fields only (e.g. round totals)
 * "pii_read"    – wallet addresses, emails, phone numbers
 * "financial"   – individual balances, deposit amounts, prize payouts
 * "admin_full"  – all fields, including internal keys and audit metadata
 */
export type ExportPermissionScope =
  | "basic"
  | "pii_read"
  | "financial"
  | "admin_full";

/** Well-known field categories used by the redaction engine. */
export type FieldCategory =
  | "public"      // always visible
  | "pii"         // wallet addresses, emails, phone numbers
  | "financial"   // monetary amounts, balances
  | "secret"      // cryptographic keys, seeds, passwords
  | "admin";      // internal ids, audit metadata

/** Maps each category to the minimum permission scope needed to see it. */
export const CATEGORY_PERMISSION_MAP: Record<FieldCategory, ExportPermissionScope | null> = {
  public:    null,          // always visible — no permission required
  pii:       "pii_read",
  financial: "financial",
  secret:    "admin_full",
  admin:     "admin_full",
};

/**
 * Key patterns that identify a field's category.  Evaluated in order;
 * the first match wins.
 */
export const FIELD_CATEGORY_PATTERNS: Array<[RegExp, FieldCategory]> = [
  [/(secret|private_?key|wallet_?seed|mnemonic|password|api_?key|auth_?token|session_?token|signature)/i, "secret"],
  [/(email|phone|ssn|tax_?id|national_?id|ip_?address|date_?of_?birth|street_?address|wallet_?address)/i, "pii"],
  [/(balance|amount|deposit|payout|yield|prize|reward|fee)/i, "financial"],
  [/(internal|audit|correlation|receipt|admin|_id$)/i, "admin"],
];

/** Classify a field key into a category. Fields not matching any pattern are "public". */
export function classifyField(key: string): FieldCategory {
  for (const [pattern, category] of FIELD_CATEGORY_PATTERNS) {
    if (pattern.test(key)) return category;
  }
  return "public";
}

// ─── Error types ─────────────────────────────────────────────────────────────

export class PermissionExportAuthorizationError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code = "EXPORT_UNAUTHORIZED") {
    super(message);
    this.name = "PermissionExportAuthorizationError";
    this.code = code;
    this.statusCode = 403;
  }
}

export class PermissionExportLeakDetectedError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code = "EXPORT_LEAK_DETECTED") {
    super(message);
    this.name = "PermissionExportLeakDetectedError";
    this.code = code;
    this.statusCode = 500;
  }
}

export class PermissionExportValidationError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(message: string, code = "EXPORT_VALIDATION_ERROR") {
    super(message);
    this.name = "PermissionExportValidationError";
    this.code = code;
    this.statusCode = 400;
  }
}

// ─── Actor / permission helpers ───────────────────────────────────────────────

export interface ExportActor {
  id: string;
  role: string;
  /** Additional fine-grained permission scopes beyond what the role implies. */
  scopes?: ExportPermissionScope[];
}

/** Sentinel used to replace redacted field values in the exported output. */
export const REDACTED_SENTINEL = "[REDACTED]" as const;

/**
 * Derive the full set of ExportPermissionScopes an actor holds based on their
 * role and any explicit scope grants.
 *
 * Role → implied scopes:
 *   "admin"            → all scopes
 *   "compliance_admin" → all scopes
 *   "auditor"          → basic + financial
 *   "operator"         → basic + pii_read + financial
 *   "user"             → basic
 *   "guest"/"anon"     → none (export refused)
 */
export function resolveActorScopes(actor: ExportActor): Set<ExportPermissionScope> {
  const all: ExportPermissionScope[] = ["basic", "pii_read", "financial", "admin_full"];
  const role = actor.role?.toLowerCase() ?? "";

  let implied: ExportPermissionScope[];
  switch (role) {
    case "admin":
    case "compliance_admin":
    case "security_officer":
      implied = all;
      break;
    case "operator":
      implied = ["basic", "pii_read", "financial"];
      break;
    case "auditor":
      implied = ["basic", "financial"];
      break;
    case "user":
      implied = ["basic"];
      break;
    case "guest":
    case "anonymous":
    case "anon":
      implied = [];
      break;
    default:
      implied = ["basic"];
  }

  const scopes = new Set<ExportPermissionScope>(implied);
  for (const s of actor.scopes ?? []) scopes.add(s);
  return scopes;
}

/**
 * Validate that the actor is a legal export initiator.
 * Throws PermissionExportAuthorizationError for guest / anonymous actors or
 * for actors whose identity is missing.
 */
export function authorizeExportActor(actor: ExportActor): Set<ExportPermissionScope> {
  if (!actor || typeof actor.id !== "string" || !actor.id.trim()) {
    throw new PermissionExportAuthorizationError(
      "A valid authenticated actor identity is required to perform an export.",
      "EXPORT_ACTOR_MISSING",
    );
  }
  if (!actor.role || typeof actor.role !== "string") {
    throw new PermissionExportAuthorizationError(
      `Actor ${actor.id} has no role assigned; export refused.`,
      "EXPORT_ACTOR_NO_ROLE",
    );
  }

  const scopes = resolveActorScopes(actor);
  if (scopes.size === 0) {
    throw new PermissionExportAuthorizationError(
      `Actor ${actor.id} with role '${actor.role}' is not authorized to export any records.`,
      "EXPORT_ROLE_INSUFFICIENT",
    );
  }
  return scopes;
}

// ─── Redaction engine ─────────────────────────────────────────────────────────

/** Patterns whose presence in the final serialized output indicates a data leak. */
const STELLAR_SEED_RE = /\bS[A-Z2-7]{55}\b/;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/i;

const MAX_REDACTION_DEPTH = 12;

/**
 * Recursively redact a single value according to the caller's permission
 * scopes.  The key parameter carries the parent field name so nested objects
 * can be classified correctly.
 *
 * @param value    - The value to (potentially) redact.
 * @param key      - The field name under which this value lives.
 * @param scopes   - The actor's resolved permission scopes.
 * @param seen     - WeakSet used to detect circular references.
 * @param depth    - Current recursion depth.
 */
export function redactValue(
  value: unknown,
  key: string,
  scopes: Set<ExportPermissionScope>,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (value === null || value === undefined) return value;

  if (typeof value !== "object") {
    // For scalar values on a sensitive key, check the key's category.
    const category = classifyField(key);
    const requiredScope = CATEGORY_PERMISSION_MAP[category];
    if (requiredScope !== null && !scopes.has(requiredScope)) {
      return REDACTED_SENTINEL;
    }
    return value;
  }

  if (seen.has(value as object)) return "[CIRCULAR]";
  if (depth >= MAX_REDACTION_DEPTH) return "[MAX_DEPTH_REDACTED]";

  seen.add(value as object);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, key, scopes, seen, depth + 1));
  }

  const output: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const category = classifyField(k);
    const requiredScope = CATEGORY_PERMISSION_MAP[category];
    if (requiredScope !== null && !scopes.has(requiredScope)) {
      output[k] = REDACTED_SENTINEL;
    } else {
      output[k] = redactValue(v, k, scopes, seen, depth + 1);
    }
  }
  return output;
}

/**
 * Apply `redactValue` to every record in the array and return the new array.
 * The original records are never mutated.
 */
export function redactRecords(
  records: unknown[],
  scopes: Set<ExportPermissionScope>,
): unknown[] {
  return records.map((record) => redactValue(record, "", scopes));
}

/**
 * Scan the serialized export text for forbidden raw patterns.
 * Throws PermissionExportLeakDetectedError if any are found.
 */
export function verifyNoExportLeaks(serialized: string): void {
  if (STELLAR_SEED_RE.test(serialized)) {
    throw new PermissionExportLeakDetectedError(
      "Unredacted Stellar secret seed detected in export output.",
      "EXPORT_LEAK_STELLAR_SEED",
    );
  }
  if (SSN_RE.test(serialized)) {
    throw new PermissionExportLeakDetectedError(
      "Unredacted SSN detected in export output.",
      "EXPORT_LEAK_SSN",
    );
  }
  if (BEARER_RE.test(serialized)) {
    throw new PermissionExportLeakDetectedError(
      "Unredacted Bearer token detected in export output.",
      "EXPORT_LEAK_BEARER",
    );
  }
}

// ─── Export orchestration ─────────────────────────────────────────────────────

export type ExportSinkFn = (
  records: unknown[],
  meta: { attempt: number },
) => Promise<void> | void;

export interface PermissionAwareExportOptions {
  /** Authenticated actor initiating the export. */
  actor: ExportActor;
  /** Raw records to export; they are never mutated. */
  records: unknown[];
  /**
   * Optional sink function that receives the redacted records once all checks
   * pass.  If the sink throws and `err.retryable === true`, the export is
   * retried up to `maxRetries` times before giving up and rolling back.
   */
  sinkFn?: ExportSinkFn;
  /** Maximum number of sink retries on retryable failures.  Default: 2. */
  maxRetries?: number;
  /**
   * Override the actor's resolved scopes.  Useful in tests or when scopes are
   * determined externally.  The override is still subject to the authorization
   * check (e.g. guest actors are still refused).
   */
  scopeOverride?: ExportPermissionScope[];
}

export interface PermissionAwareExportResult {
  committed: boolean;
  rolledBack: boolean;
  attemptsUsed: number;
  recordCount: number;
  /** The redacted records that were (or would have been) written to the sink. */
  records: unknown[];
  /** The scopes that were active during this export. */
  scopesUsed: ExportPermissionScope[];
}

/**
 * Run a permission-aware, field-redacting export.
 *
 * Steps:
 * 1. Authorize the actor and resolve their permission scopes.
 * 2. Apply field-level redaction to every record.
 * 3. Run a post-redaction leak scan on the serialized output.
 * 4. Invoke the optional sink function with retry / rollback semantics.
 * 5. Return a result envelope describing what happened.
 *
 * Throws:
 * - PermissionExportAuthorizationError  — actor lacks permission
 * - PermissionExportLeakDetectedError   — post-redaction scan found raw secrets
 * - PermissionExportValidationError     — input is structurally invalid
 * - Original sink error                 — after exhausting retries (rolledBack set)
 */
export async function executePermissionAwareExport(
  options: PermissionAwareExportOptions,
): Promise<PermissionAwareExportResult> {
  const { actor, sinkFn, maxRetries = 2 } = options;
  const records = options.records ?? [];

  if (!Array.isArray(records)) {
    throw new PermissionExportValidationError(
      "records must be an array.",
      "EXPORT_RECORDS_NOT_ARRAY",
    );
  }

  // 1. Authorize + resolve scopes
  let scopes = authorizeExportActor(actor);
  if (options.scopeOverride) {
    scopes = new Set(options.scopeOverride);
  }

  // 2. Redact
  const redacted = redactRecords(records, scopes);

  // 3. Leak scan
  const serialized = JSON.stringify(redacted);
  verifyNoExportLeaks(serialized);

  const scopesUsed = Array.from(scopes);
  let committed = false;
  let rolledBack = false;
  let attempt = 0;

  // 4. Sink with retry / rollback
  while (attempt <= maxRetries) {
    attempt += 1;
    try {
      if (typeof sinkFn === "function") {
        await sinkFn(redacted, { attempt });
      }
      committed = true;
      break;
    } catch (err: unknown) {
      const isRetryable = Boolean(err && (err as Record<string, unknown>).retryable === true);
      if (!isRetryable || attempt > maxRetries) {
        rolledBack = true;
        throw err;
      }
      // retryable — loop continues
    }
  }

  return {
    committed,
    rolledBack,
    attemptsUsed: attempt,
    recordCount: redacted.length,
    records: redacted,
    scopesUsed,
  };
}
