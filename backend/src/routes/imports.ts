import type { FastifyPluginAsync, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import { AppError } from "../errors.js";
import { ok } from "../responses.js";
import { ERROR_CODES } from "../constants.js";
import {
  IMPORT_FORMAT_VERSION,
  IMPORT_MAX_ROWS,
  type DataImportService,
} from "../services/dataImport.js";
import { validateFileType } from "../services/strictAllowlistService.js";

export interface DuplicateReport {
  key: string;
  severity: "exact" | "ambiguous";
  indexes: number[];
}

const importBody = z.object({
  format_version: z.literal(IMPORT_FORMAT_VERSION),
  filename: z.string().optional(),
  /** Defaults to a dry run: committing requires an explicit `dry_run: false`. */
  dry_run: z.boolean().default(true),
  /**
   * #1274: optional client-chosen batch id, so a client can cancel a long
   * run before its response arrives. Server-generated when omitted.
   */
  import_batch_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(),
  records: z.array(z.unknown()).max(IMPORT_MAX_ROWS),
});

const cancelImportBody = z.object({
  import_batch_id: z.string().min(1),
});

const verifyProvenanceBody = z.object({
  record_id: z.string().min(1),
  provenance: z.record(z.unknown()).optional(),
  payload: z.unknown().optional(),
  allow_legacy_unsigned: z.boolean().default(false),
});

/**
 * Post /imports/saved-pools (#773): imports into the caller's own wallet only.
 * Requires `own.data.import`; the wallet is taken from the session, never the body.
 */
export const importsRoutes =
  (svc: DataImportService, guard: preHandlerHookHandler): FastifyPluginAsync =>
  async (app) => {
    app.post("/imports/saved-pools", { preHandler: [guard] }, async (req) => {
      const body = importBody.parse(req.body);
      if (body.filename) {
        const fileCheck = validateFileType(body.filename);
        if (!fileCheck.allowed) {
          throw AppError.badRequest(fileCheck.code, `Import file rejected: ${fileCheck.reason}`);
        }
      }
      const wallet = req.principal?.walletAddress;
      if (!wallet)
        throw AppError.forbidden("a wallet session is required to import data");
      const result = await svc.run({
        wallet,
        records: body.records,
        dryRun: body.dry_run,
        importBatchId: body.import_batch_id,
      });
      const duplicates = detectDuplicates(body.records);
      if (duplicates.length > 0) {
        const exact = duplicates.filter((d) => d.severity === "exact");
        if (exact.length > 0) {
          throw AppError.conflict(
            ERROR_CODES.CONFLICT,
            "exact duplicate records detected",
            JSON.stringify({ duplicates: exact }),
          );
        }
        return ok({
          ...result,
          duplicates: duplicates.map((d) => ({ ...d, reviewRequired: true })),
        });
      }
      return ok(result);
    });

    // Safe cancellation endpoint for long-running imports (#987, #1274).
    // Owner-checked (403 for another wallet's batch unless maintainer/admin)
    // and idempotent: retrying after a timeout returns `already_cancelled`.
    app.post("/imports/saved-pools/cancel", { preHandler: [guard] }, async (req) => {
      const body = cancelImportBody.parse(req.body);
      const wallet = req.principal?.walletAddress;
      if (!wallet)
        throw AppError.forbidden("a wallet session is required to cancel an import");
      const role = (req.principal as { role?: string } | undefined)?.role;
      const result = svc.requestCancel(body.import_batch_id, {
        wallet,
        privileged: role === "maintainer" || role === "admin",
      });
      return ok({
        import_batch_id: body.import_batch_id,
        // Legacy fields (#987) keep their meaning for existing clients.
        cancelled: result.cancelled,
        status: result.cancelled ? "cancelled" : "not_found_or_completed",
        outcome: result.outcome,
      });
    });

    // Verify cryptographic provenance for an imported record
    app.post("/imports/saved-pools/verify-provenance", { preHandler: [guard] }, async (req) => {
      const body = verifyProvenanceBody.parse(req.body);
      const wallet = req.principal?.walletAddress;
      if (!wallet) {
        throw AppError.forbidden("a wallet session is required to verify import provenance");
      }
      const role = (req.principal as { role?: string } | undefined)?.role;
      const isPrivileged = role === "maintainer" || role === "admin";
      const verification = svc.verifyProvenance({
        recordId: body.record_id,
        provenance: body.provenance as Parameters<DataImportService["verifyProvenance"]>[0]["provenance"],
        payload: body.payload,
        expectedActor: isPrivileged ? undefined : wallet,
        allowLegacyUnsigned: body.allow_legacy_unsigned,
      });
      if (!isPrivileged && verification.status === "actor_mismatch") {
        throw AppError.forbidden("not authorized to verify provenance for another wallet's imported record");
      }
      return ok({
        record_id: body.record_id,
        valid: verification.valid,
        status: verification.status,
        key_id: verification.keyId ?? null,
        payload_hash: verification.payloadHash ?? null,
        envelope_hash: verification.envelopeHash ?? null,
        ...(verification.reason ? { reason: verification.reason } : {}),
      });
    });
  };

function canonicalize(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value.trim().toLowerCase();
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (Array.isArray(value)) return value.map(canonicalize).join("|");
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => [k, canonicalize(v)] as [string, string])
      .sort(([a], [b]) => a.localeCompare(b));
    return entries.map(([i, v]) => `${i}:${v}`).join("|");
  }
  return String(value);
}

function duplicateKey(record: unknown): string {
  if (record === null || typeof record !== "object")
    return canonicalize(record);
  const r = record as Record<string, unknown>;
  const fields = [
    "vaultAddress",
    "walletAddress",
    "chainId",
    "asset",
    "amount",
    "name",
  ];
  const parts = fields
    .filter((f) => f in r)
    .map((f) => `${f}:${canonicalize(r[f])}`);
  if (parts.length > 0) return parts.join("|");
  return canonicalize(r);
}

export function detectDuplicates(records: unknown[]): DuplicateReport[] {
  const byKey = new Map<string, number[]>();
  records.forEach((record, index) => {
    const key = duplicateKey(record);
    const existing = byKey.get(key);
    if (existing) existing.push(index);
    else byKey.set(key, [index]);
  });
  const reports: DuplicateReport[] = [];
  for (const [key, indexes] of byKey) {
    if (indexes.length > 1) reports.push({ key, severity: "exact", indexes });
  }
  return reports;
}
