import { createHash } from "node:crypto";
import { AppError } from "../errors.js";
import { ERROR_CODES } from "../constants.js";
import { hasPermission } from "../../../lib/rbac.js";
import type { Principal } from "../middleware/rbac.js";
import type { ActionRecord } from "../types.js";
import type { SavedPoolRecord } from "./savedPools.js";
import { SensitiveFieldAccessLogger, sensitiveAccessLogger } from "../../../lib/sensitive-field-access.js";
import { sensitiveAccessId } from "../utils/sensitiveAccessId.js";

/** Bump the major version on any breaking change to the exported record shapes. */
export const EXPORT_SCHEMA_VERSION = "1.0.0";
/** Hard cap per section so a single request can't page an unbounded table. */
export const EXPORT_MAX_RECORDS = 10_000;
/** Exports are generated on demand and never stored; consumers must discard them after this window. */
export const EXPORT_RETENTION_HOURS = 24;
const PAGE_SIZE = 500;

export const EXPORT_SECTIONS = ["actions", "saved_pools"] as const;
export type ExportSection = (typeof EXPORT_SECTIONS)[number];

/**
 * Field-level authorization. These fields come from the action's free-form
 * payload, which lib/sensitive-field-access.ts classes as sensitive (`amount`,
 * `action_payload`), so only the wallet's owner receives them. An export of
 * someone else's wallet (`admin.export.any`) omits them and lists them in
 * `metadata.redacted_fields`.
 */
export const OWNER_ONLY_FIELDS: Readonly<Record<ExportSection, readonly string[]>> = {
  actions: ["pool_id", "asset", "amount"],
  saved_pools: [],
};
export const EXPORT_ACTION_FIELDS = [
  "id", "date", "action_type", "pool_id", "asset", "amount", "status",
  "tx_hash", "error_code", "submitted_at", "confirmed_at",
] as const;
export const EXPORT_SAVED_POOL_FIELDS = [
  "pool_id", "pool_name", "status", "tvl", "asset", "participant_count",
  "expected_yield", "prize", "opens_at", "locks_at", "draws_at", "provenance",
] as const;
export type ExportField =
  | (typeof EXPORT_ACTION_FIELDS)[number]
  | (typeof EXPORT_SAVED_POOL_FIELDS)[number];

type Page<T> = { items: T[]; nextCursor: string | null };

/** Narrow read port so the service is testable without a database. */
export interface ExportSource {
  listActions(params: { walletAddress: string; cursor: string | null; limit: number }): Promise<Page<ActionRecord>>;
  listSavedPools(walletAddress: string, cursor: string | null, limit: number): Promise<Page<SavedPoolRecord>>;
}

export type ExportRequest = {
  principal: Principal;
  /** Wallet to export; defaults to the caller's own wallet. */
  wallet?: string;
  sections?: readonly ExportSection[];
  /** Optional field allowlist. Unknown or unauthorized fields fail closed. */
  fields?: readonly ExportField[];
  /** Backward-compatible spelling for field-level API consumers. */
  fieldNames?: readonly ExportField[];
  now?: Date;
  maxRecords?: number;
  exportId?: string;
  signal?: AbortSignal;
};

export type ExportBundle = {
  metadata: {
    schema_version: string;
    generated_at: string;
    expires_at: string;
    retention_hours: number;
    wallet: string;
    generated_by_role: string;
    sections: ExportSection[];
    record_counts: Record<string, number>;
    /** `section.field` names withheld from this caller; empty for the wallet's owner. */
    redacted_fields: string[];
    truncated: boolean;
    max_records_per_section: number;
    checksum: string;
  };
  data: Partial<Record<ExportSection, unknown[]>>;
};

/**
 * Privacy-safe projections: an explicit allowlist of fields. Internal
 * identifiers (idempotency keys, correlation ids, worker ids), free-form
 * payloads and error details are intentionally left out.
 */
function projectAction(r: ActionRecord, fields?: readonly ExportField[]) {
  const payload = (r.actionPayload as Record<string, unknown> | null) ?? {};
  const projected = {
    id: r.id,
    date: r.createdAt.toISOString(),
    action_type: r.actionType,
    pool_id: String(payload["vault_id"] ?? payload["pool_id"] ?? ""),
    asset: String(payload["token"] ?? payload["asset"] ?? ""),
    amount: String(payload["amount"] ?? ""),
    status: r.status,
    tx_hash: r.txHash ?? "",
    error_code: r.errorCode ?? "",
    submitted_at: r.submittedAt?.toISOString() ?? "",
    confirmed_at: r.confirmedAt?.toISOString() ?? "",
  };
  return fields
    ? Object.fromEntries(Object.entries(projected).filter(([key]) => fields.includes(key as ExportField)))
    : projected;
}

function projectSavedPool(r: SavedPoolRecord, fields?: readonly ExportField[]) {
  const projected = {
    pool_id: r.poolId,
    pool_name: r.poolName,
    status: r.status,
    tvl: r.tvl,
    asset: r.asset,
    participant_count: r.participantCount,
    expected_yield: r.expectedYield,
    prize: r.prize,
    opens_at: r.opensAt?.toISOString() ?? null,
    locks_at: r.locksAt?.toISOString() ?? null,
    draws_at: r.drawsAt?.toISOString() ?? null,
    ...(r.provenance ? { provenance: structuredClone(r.provenance) } : {}),
  };
  return fields
    ? Object.fromEntries(Object.entries(projected).filter(([key]) => fields.includes(key as ExportField)))
    : projected;
}

function omit(row: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  return fields.length ? Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key))) : row;
}

async function collect<T, U>(
  fetchPage: (cursor: string | null, limit: number) => Promise<Page<T>>,
  project: (row: T) => U,
  filter: (row: T) => boolean,
  max: number,
  signal?: AbortSignal,
): Promise<{ rows: U[]; truncated: boolean }> {
  const rows: U[] = [];
  let cursor: string | null = null;
  for (;;) {
    if (signal?.aborted) {
      throw AppError.conflict(ERROR_CODES.OPERATION_CANCELLED, "export operation was cancelled by client request");
    }
    const page = await fetchPage(cursor, PAGE_SIZE);
    for (const item of page.items) {
      if (signal?.aborted) {
        throw AppError.conflict(ERROR_CODES.OPERATION_CANCELLED, "export operation was cancelled by client request");
      }
      if (!filter(item)) continue;
      if (rows.length >= max) return { rows, truncated: true };
      rows.push(project(item));
    }
    if (!page.nextCursor) return { rows, truncated: false };
    cursor = page.nextCursor;
  }
}

export class DataExportService {
  private readonly activeExports = new Map<string, { controller: AbortController; wallet: string }>();

  constructor(private readonly source: ExportSource, private readonly accessLogger: SensitiveFieldAccessLogger = sensitiveAccessLogger) {}

  registerActiveExport(exportId: string, wallet: string, controller: AbortController): void {
    this.activeExports.set(exportId, { controller, wallet });
  }

  cancelExport(exportId: string, principal: Principal): { cancelled: boolean; exportId: string } {
    const active = this.activeExports.get(exportId);
    if (!active) {
      return { cancelled: false, exportId };
    }
    this.authorize(principal, active.wallet);
    active.controller.abort();
    this.activeExports.delete(exportId);
    return { cancelled: true, exportId };
  }

  /** Callers may export their own wallet; `admin.export.any` is required for anyone else's. */
  authorize(principal: Principal, wallet: string): void {
    if (principal.walletAddress && principal.walletAddress === wallet) return;
    if (hasPermission([principal.role], "admin.export.any")) return;
    this.accessLogger.logAccess({ actor: sensitiveAccessId(principal.subject), purpose: "data_export",
      resourceType: "wallet_export", resourceId: sensitiveAccessId(wallet), fieldNames: ["wallet_address", "amount"], authorized: false });
    throw AppError.forbidden("cannot export data outside your authorization scope");
  }

  private authorizeFields(principal: Principal, wallet: string, fields: readonly ExportField[] | undefined): void {
    if (!fields?.length) return;
    const allowed = new Set<ExportField>([
      ...EXPORT_ACTION_FIELDS,
      ...EXPORT_SAVED_POOL_FIELDS,
    ]);
    const unknown = fields.filter((field) => !allowed.has(field));
    if (unknown.length > 0) {
      throw AppError.forbidden("requested export fields are outside the privacy-safe field allowlist");
    }
    const ownWallet = principal.walletAddress && principal.walletAddress === wallet;
    const maintainer = hasPermission([principal.role], "admin.export.any");
    if (!ownWallet && !maintainer) {
      throw AppError.forbidden("cannot export fields outside your authorization scope");
    }
  }

  async build(req: ExportRequest): Promise<ExportBundle> {
    const wallet = req.wallet ?? req.principal.walletAddress;
    if (!wallet) throw AppError.validation("wallet is required");
    this.authorize(req.principal, wallet);

    const sections = [...new Set(req.sections?.length ? req.sections : EXPORT_SECTIONS)];
    const fields = req.fields ?? req.fieldNames;
    this.authorizeFields(req.principal, wallet, fields);
    const max = req.maxRecords ?? EXPORT_MAX_RECORDS;
    const now = req.now ?? new Date();
    const data: ExportBundle["data"] = {};
    let truncated = false;
    // Same test authorize() passes the owner on; everyone else got here through admin.export.any.
    const isOwner = req.principal.walletAddress === wallet;
    const withheld = (section: ExportSection) => (isOwner ? [] : OWNER_ONLY_FIELDS[section]);

    if (sections.includes("actions")) {
      const r = await collect(
        (cursor, limit) => this.source.listActions( { walletAddress: wallet, cursor, limit }),
        (row) => omit(projectAction(row, fields), withheld("actions")),
        (row) => row.redactedAt === null || row.redactedAt === undefined, // scrubbed rows are never exported
        max,
        req.signal,
      );
      data.actions = r.rows;
      truncated ||= r.truncated;
    }
    if (sections.includes("saved_pools")) {
      const r = await collect(
        (cursor, limit) => this.source.listSavedPools(wallet, cursor, limit),
        (row) => omit(projectSavedPool(row, fields), withheld("saved_pools")),
        () => true,
        max,
        req.signal,
      );
      data.saved_pools = r.rows;
      truncated ||= r.truncated;
    }

    const recordCounts = Object.fromEntries(sections.map((s) => [s, data[s]?.length ?? 0]));
    const redactedFields = sections.flatMap((s) => withheld(s).map((f) => `${s}.${f}`));
    this.accessLogger.logAccess({
      actor: sensitiveAccessId(req.principal.subject), purpose: "data_export", resourceType: "wallet_export", resourceId: sensitiveAccessId(wallet),
      // Only the sensitive fields this caller actually received.
      fieldNames: ["wallet_address", ...(sections.includes("actions") && isOwner ? ["amount", "action_payload"] : [])],
      authorized: true, resourceCount: Math.max(1, Object.values(recordCounts).reduce((a, b) => a + b, 0)),
    });
    return {
      metadata: {
        schema_version: EXPORT_SCHEMA_VERSION,
        generated_at: now.toISOString(),
        expires_at: new Date(now.getTime() + EXPORT_RETENTION_HOURS * 3_600_000).toISOString(),
        retention_hours: EXPORT_RETENTION_HOURS,
        wallet,
        generated_by_role: req.principal.role,
        sections,
        record_counts: recordCounts,
        redacted_fields: redactedFields,
        truncated,
        max_records_per_section: max,
        checksum: createHash("sha256").update(JSON.stringify(data)).digest("hex"),
      },
      data,
    };
  }
}
