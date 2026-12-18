import { AppError } from "../errors.js";
import { ERROR_CODES } from "../constants.js";
import { savedPoolRecord } from "../schemas/savedPools.js";
import type { SavedPoolInput, SavedPoolRecord } from "./savedPools.js";
import { randomUUID } from "node:crypto";
import {
  provenanceManager,
  type CryptographicProvenanceProof,
  type ProvenanceVerificationResult,
  type RecordProvenance,
} from "../../../lib/record-provenance.js";

/** Supported import format version (matches the `saved_pools` export section). */
export const IMPORT_FORMAT_VERSION = "1.0.0";
export const IMPORT_MAX_ROWS = 1000;

export interface ProvenanceCryptoConfig {
  /** Active signing key identifier (supports key rotation). */
  keyId: string;
  /** Active HMAC-SHA256 signing secret. */
  signingSecret: string;
  /** Optional map of historical keyId -> secret for verifying rotated records. */
  verificationKeys?: Record<string, string>;
}

/** Narrow port over SavedPoolsService so dry runs can be proven write-free. */
export interface ImportTarget {
  findByPoolIds(walletAddress: string, poolIds: string[]): Promise<SavedPoolRecord[]>;
  savePool(input: SavedPoolInput): Promise<{ record: SavedPoolRecord; created: boolean }>;
}

export type ImportRowAction = "create" | "update" | "skip" | "error";

export type ImportRowResult = {
  /** Zero-based index into the submitted `records` array. */
  index: number;
  pool_id: string | null;
  action: ImportRowAction;
  reason?: "unchanged" | "duplicate_in_file" | "invalid" | "write_failed" | "provenance_failed" | "cancelled";
  errors?: string[];
  /** Cryptographic provenance proof attached when signing is configured. */
  provenance_proof?: CryptographicProvenanceProof;
};

/**
 * Outcome of a cancellation request (#1274). Cancellation is cooperative:
 * the run stops before its next row write; a write already in flight
 * finishes, and every row that was applied is listed in the report's
 * `rollback` section so the partial import can be undone.
 */
export type CancelOutcome =
  /** The run was live and has been signalled; it stops before its next write. */
  | "cancelling"
  /** A previous request already cancelled this run (idempotent retry). */
  | "already_cancelled"
  /** The run finished before the request arrived; nothing was cancelled. */
  | "completed"
  /** No run with this id is known (never started, or evicted from history). */
  | "not_found";

export type CancelResult = { import_batch_id: string; outcome: CancelOutcome; cancelled: boolean };

/** How many finished runs are remembered so retried cancels stay idempotent. */
export const IMPORT_RUN_HISTORY_LIMIT = 500;

type ActiveRun = { controller: AbortController; wallet: string | null };
type FinishedRun = { wallet: string | null; cancelled: boolean };

export type ImportReport = {
  import_batch_id: string;
  format_version: string;
  dry_run: boolean;
  wallet: string;
  cancelled?: boolean;
  cancellation_reason?: string;
  /** True when cryptographic provenance signing was enabled for this run. */
  provenance_signed?: boolean;
  summary: { total: number; create: number; update: number; skip: number; error: number };
  rows: ImportRowResult[];
  /** Present after a committed run: exactly how to undo it. */
  rollback?: {
    /** Pools this run created; remove them (DELETE /saved-pools/:poolId). */
    delete_pool_ids: string[];
    /** Pools this run overwrote; re-import these previous values to restore them. */
    restore_records: unknown[];
  };
};

type Parsed = ReturnType<typeof savedPoolRecord.parse>;

const toDate = (v: string | null | undefined) => (v ? new Date(v) : null);

function toInput(wallet: string, p: Parsed): SavedPoolInput {
  return {
    walletAddress: wallet,
    pool: {
      poolId: p.pool_id,
      poolName: p.pool_name,
      status: p.status,
      tvl: p.tvl,
      asset: p.asset,
      participantCount: p.participant_count,
      expectedYield: p.expected_yield,
      prize: p.prize ?? null,
      opensAt: toDate(p.opens_at),
      locksAt: toDate(p.locks_at),
      drawsAt: toDate(p.draws_at),
    },
  };
}

const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

function unchanged(existing: SavedPoolRecord, p: Parsed): boolean {
  return (
    existing.poolName === p.pool_name &&
    existing.status === p.status &&
    existing.tvl === p.tvl &&
    existing.asset === p.asset &&
    existing.participantCount === p.participant_count &&
    existing.expectedYield === p.expected_yield &&
    (existing.prize ?? null) === (p.prize ?? null) &&
    iso(existing.opensAt) === iso(toDate(p.opens_at)) &&
    iso(existing.locksAt) === iso(toDate(p.locks_at)) &&
    iso(existing.drawsAt) === iso(toDate(p.draws_at))
  );
}

function projectRecord(r: SavedPoolRecord) {
  return {
    pool_id: r.poolId,
    pool_name: r.poolName,
    status: r.status,
    tvl: r.tvl,
    asset: r.asset,
    participant_count: r.participantCount,
    expected_yield: r.expectedYield,
    prize: r.prize,
    opens_at: iso(r.opensAt),
    locks_at: iso(r.locksAt),
    draws_at: iso(r.drawsAt),
  };
}

/**
 * Bulk import of a wallet's saved pools (#773).
 *
 * -  pool_id` is the external id: re-running the same import is idempotent
 *   (identical rows are `skip`ped, changed rows `update`d’s, new rows `create`d’s).
 * - A dry run classifies every row but performs no writes.
 * - Rows are validated and applied independently; one bad row never blocks or
 *   rolls back the others. The report says exactly what was applied and how
 *   to undo it, so partial imports are recoverable.
 * - Ledger actions are deliberately NOT importable: they are derived from
 *   on-chain events and imported rows could forge history.
 */
export class DataImportService {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly finishedRuns = new Map<string, FinishedRun>();

  constructor(
    private readonly target: ImportTarget,
    private readonly provenanceCrypto?: ProvenanceCryptoConfig,
  ) {}

  /**
   * Verify cryptographic provenance for an imported saved-pool record using
   * the configured signing keyring.
   */
  verifyProvenance(input: {
    recordId: string;
    provenance?: RecordProvenance;
    payload?: unknown;
    expectedActor?: string;
    allowLegacyUnsigned?: boolean;
  }): ProvenanceVerificationResult {
    const keys: Record<string, string> = {
      ...(this.provenanceCrypto?.verificationKeys ?? {}),
    };
    if (this.provenanceCrypto?.keyId && this.provenanceCrypto.signingSecret) {
      keys[this.provenanceCrypto.keyId] = this.provenanceCrypto.signingSecret;
    }
    return provenanceManager.verifyCryptographicProvenance(
      { id: input.recordId, provenance: input.provenance },
      {
        payload: input.payload,
        keys,
        expectedActor: input.expectedActor,
        allowLegacyUnsigned: input.allowLegacyUnsigned,
      },
    );
  }

  /**
   * Registers an externally-owned controller. Kept for backwards
   * compatibility (#987); `run()` now registers its own controller.
   */
  registerActiveController(batchId: string, controller: AbortController, wallet: string | null = null): void {
    this.activeRuns.set(batchId, { controller, wallet });
  }

  /** Legacy boolean contract (#987): true only when a live run was signalled. */
  cancelActiveRun(batchId: string): boolean {
    return this.requestCancel(batchId, { privileged: true }).outcome === "cancelling";
  }

  /** True while a run with this id is executing. */
  isRunActive(batchId: string): boolean {
    return this.activeRuns.has(batchId);
  }

  /**
   * Safe, owner-checked, idempotent cancellation (#1274).
   *
   * - Only the wallet that started the run may cancel it unless `privileged`
   *   (maintainer/admin). A mismatch throws 403 for live *and* finished runs,
   *   so the endpoint cannot be used to probe other wallets' batch ids.
   * - Retrying a cancel returns `already_cancelled` rather than an error.
   * - Cancelling a finished run is a no-op reported as `completed`: nothing
   *   is rolled back implicitly; use the run report's `rollback` section.
   */
  requestCancel(batchId: string, actor: { wallet?: string; privileged?: boolean }): CancelResult {
    const authorize = (owner: string | null) => {
      if (actor.privileged || owner === null) return;
      if (owner !== actor.wallet) throw AppError.forbidden("not authorized to cancel this import batch");
    };
    const active = this.activeRuns.get(batchId);
    if (active) {
      authorize(active.wallet);
      if (active.controller.signal.aborted) {
        return { import_batch_id: batchId, outcome: "already_cancelled", cancelled: true };
      }
      active.controller.abort();
      return { import_batch_id: batchId, outcome: "cancelling", cancelled: true };
    }
    const finished = this.finishedRuns.get(batchId);
    if (finished) {
      authorize(finished.wallet);
      return finished.cancelled
        ? { import_batch_id: batchId, outcome: "already_cancelled", cancelled: true }
        : { import_batch_id: batchId, outcome: "completed", cancelled: false };
    }
    return { import_batch_id: batchId, outcome: "not_found", cancelled: false };
  }

  private rememberFinished(batchId: string, run: FinishedRun): void {
    this.finishedRuns.delete(batchId);
    this.finishedRuns.set(batchId, run);
    while (this.finishedRuns.size > IMPORT_RUN_HISTORY_LIMIT) {
      const oldest = this.finishedRuns.keys().next().value;
      if (oldest === undefined) break;
      this.finishedRuns.delete(oldest);
    }
  }

  async run(input: {
    wallet: string;
    records: unknown[];
    dryRun: boolean;
    signal?: AbortSignal;
    importBatchId?: string;
  }): Promise<ImportReport> {
    const { wallet, records, dryRun } = input;
    const importBatchId = input.importBatchId ?? randomUUID();
    if (records.length > IMPORT_MAX_ROWS) {
      throw AppError.validation(`too many records (max ${IMPORT_MAX_ROWS})`);
    }
    // #1274: a batch id identifies one run. Reusing a live id would let two
    // runs share a cancellation handle, and reusing a finished one would make
    // cancel replies ambiguous, so both are rejected.
    if (this.activeRuns.has(importBatchId) || this.finishedRuns.has(importBatchId)) {
      throw AppError.conflict(ERROR_CODES.CONFLICT, "import_batch_id is already in use; start a new batch");
    }

    // #1274: every run owns a controller registered under its batch id so the
    // cancel endpoint can reach it; an external signal is linked into it.
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    if (input.signal?.aborted) controller.abort();
    else input.signal?.addEventListener("abort", onExternalAbort, { once: true });
    this.activeRuns.set(importBatchId, { controller, wallet });
    let report: ImportReport | undefined;
    try {
      report = await this.execute({ wallet, records, dryRun, signal: controller.signal, importBatchId });
      return report;
    } finally {
      // Always deregister, including when the run throws, so a failed run can
      // never leave a stale handle behind (memory leak / bogus "cancelling").
      input.signal?.removeEventListener("abort", onExternalAbort);
      this.activeRuns.delete(importBatchId);
      this.rememberFinished(importBatchId, { wallet, cancelled: report?.cancelled ?? controller.signal.aborted });
    }
  }

  private async execute(input: {
    wallet: string;
    records: unknown[];
    dryRun: boolean;
    signal: AbortSignal;
    importBatchId: string;
  }): Promise<ImportReport> {
    const { wallet, records, dryRun, signal, importBatchId } = input;

    const rows: ImportRowResult[] = new Array(records.length);
    const valid: { index: number; parsed: Parsed }[] = [];
    const seen = new Set<string>();

    records.forEach((raw, index) => {
      const result = savedPoolRecord.safeParse(raw);
      if (!result.success) {
        const poolId = (raw as { pool_id?: unknown } | null)?.pool_id;
        rows[index] = {
          index,
          pool_id: typeof poolId === "string" ? poolId : null,
          action: "error",
          reason: "invalid",
          errors: result.error.issues.map((i) => `${i.path.join(".") || "record"}: ${i.message}`),
        };
        return;
      }
      const poolId = result.data.pool_id;
      if (seen.has(poolId)) {
        rows[index] = { index, pool_id: poolId, action: "skip", reason: "duplicate_in_file" };
        return;
      }
      seen.add(poolId);
      valid.push({ index, parsed: result.data });
    });

    const existing = new Map(
      (await this.target.findByPoolIds(wallet, valid.map((v) => v.parsed.pool_id))).map((r) => [r.poolId, r]),
    );

    const created: string[] = [];
    const restore: unknown[] = [];
    let isCancelled = false;

    for (let i = 0; i < valid.length; i++) {
      const { index, parsed } = valid[i];

      // Safe cooperative cancellation check between row applications
      if (signal?.aborted) {
        isCancelled = true;
        // Mark current and all remaining unapplied rows as cancelled
        for (let j = i; j < valid.length; j++) {
          const remIndex = valid[j].index;
          rows[remIndex] = {
            index: remIndex,
            pool_id: valid[j].parsed.pool_id,
            action: "skip",
            reason: "cancelled",
            errors: ["Import cancelled by user request"],
          };
        }
        break;
      }

      const prior = existing.get(parsed.pool_id);
      if (prior && unchanged(prior, parsed)) {
        rows[index] = { index, pool_id: parsed.pool_id, action: "skip", reason: "unchanged" };
        continue;
      }
      const action: ImportRowAction = prior ? "update" : "create";
      if (dryRun) {
        rows[index] = { index, pool_id: parsed.pool_id, action };
        continue;
      }
      let poolInput: SavedPoolInput;
      let provenanceProof: CryptographicProvenanceProof | undefined;
      try {
        poolInput = toInput(wallet, parsed);
        if (this.provenanceCrypto) {
          const signed = provenanceManager.attachCryptographicImportProvenance(
            { id: parsed.pool_id },
            {
              importBatchId,
              transformVersion: IMPORT_FORMAT_VERSION,
              actor: wallet,
              payload: parsed,
              signingSecret: this.provenanceCrypto.signingSecret,
              keyId: this.provenanceCrypto.keyId,
            },
          );
          poolInput.provenance = signed.provenance;
          provenanceProof = signed.provenance.cryptographicProof;
        } else {
          poolInput.provenance = provenanceManager.attachImportProvenance(
            { id: parsed.pool_id },
            importBatchId,
            IMPORT_FORMAT_VERSION,
            wallet,
          ).provenance;
        }
      } catch {
        rows[index] = {
          index,
          pool_id: parsed.pool_id,
          action: "error",
          reason: "provenance_failed",
          errors: ["Failed to generate cryptographic provenance for imported record"],
        };
        continue;
      }

      try {
        await this.target.savePool(poolInput);
        rows[index] = {
          index,
          pool_id: parsed.pool_id,
          action,
          ...(provenanceProof ? { provenance_proof: provenanceProof } : {}),
        };
        if (prior) restore.push(projectRecord(prior));
        else created.push(parsed.pool_id);
      } catch {
        rows[index] = {
          index,
          pool_id: parsed.pool_id,
          action: "error",
          reason: "write_failed",
          errors: ["A database error occurred"],
        };
      }
    }

    const summary = { total: records.length, create: 0, update: 0, skip: 0, error: 0 };
    for (const r of rows) {
      if (r) summary[r.action] += 1;
    }

    return {
      import_batch_id: importBatchId,
      format_version: IMPORT_FORMAT_VERSION,
      dry_run: dryRun,
      wallet,
      cancelled: isCancelled,
      ...(isCancelled ? { cancellation_reason: "Import cancelled by client request" } : {}),
      ...(this.provenanceCrypto ? { provenance_signed: true } : {}),
      summary,
      rows,
      ...(dryRun ? {} : { rollback: { delete_pool_ids: created, restore_records: restore } }),
    };
  }
}
