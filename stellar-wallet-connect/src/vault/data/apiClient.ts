import type { PoolActionType, PoolSummary, RewardHistoryEntry, SavedPoolEntry } from "../contract/types";

export type TransactionStatus = "pending" | "submitted" | "confirmed" | "reverted" | "failed" | "orphaned";

export interface TransactionStatusView {
  id: string;
  walletAddress: string;
  actionType: PoolActionType;
  poolId: string | null;
  amount: string | null;
  status: TransactionStatus;
  txHash: string | null;
  errorCode: string | null;
  errorDetail: string | null;
  createdAt: string;
  updatedAt: string;
  submittedAt: string | null;
  confirmedAt: string | null;
}

type ApiEnvelope<T> = { data: T };

export interface VaultMetadataRecord {
  id: string;
  risk_tier?: string | null;
  strategy?: string | null;
  lockup_days?: number | null;
  fee_bps?: number | null;
  accepted_asset?: string | null;
  operational_status?: string | null;
  metadata_version?: number | null;
}

export interface PortfolioActivePosition {
  vault_id: string;
  balance: number;
  token: string;
}

export interface PortfolioRecentActivity {
  id: string;
  action_type: string;
  status: string;
  tx_hash: string | null;
  created_at: string;
  payload: unknown;
}

/**
 * Matches GET /portfolio/summary's real response shape exactly — see
 * backend/src/services/ledger.ts's getPortfolioSummary() and
 * backend/tests/portfolio.spec.ts for the contract this mirrors.
 */
export interface PortfolioSummary {
  wallet_address: string;
  total_deposits: number;
  active_positions: PortfolioActivePosition[];
  pending_rewards: number;
  claimable_amount: number;
  invalid_action_count: number;
  recent_activity: PortfolioRecentActivity[];
}

type SavedPoolApiRecord = {
  id: string;
  wallet_address: string;
  pool_id: string;
  pool_name: string;
  status: SavedPoolEntry["status"];
  tvl: string;
  asset: string;
  participant_count: number;
  expected_yield: string;
  prize: string | null;
  opens_at: string | null;
  locks_at: string | null;
  draws_at: string | null;
  version?: number;
  created_at: string;
  updated_at: string;
};

export type SavedPoolEditChanges = Partial<
  Omit<
    Pick<
      PoolSummary,
      "name" | "status" | "tvl" | "asset" | "participantCount" | "expectedYield" | "prize" | "opensAt" | "locksAt" | "drawsAt"
    >,
    "prize"
  >
> & { prize?: string | null };

export interface SavedPoolEditResolution {
  version: number;
  applied: string[];
  rejected: Array<{
    field: string;
    winner: { edited_at: string; client_id: string };
  }>;
  unchanged: string[];
}

export interface SavedPoolEditResponse {
  saved: SavedPoolEntry;
  resolution: SavedPoolEditResolution;
}

type ActionApiRecord = {
  id: string;
  wallet_address: string;
  action_type: PoolActionType;
  action_payload: Record<string, unknown> | null;
  status: TransactionStatus;
  tx_hash: string | null;
  error_code: string | null;
  error_detail: string | null;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
  confirmed_at: string | null;
};

export function toSavedPoolEntry(row: SavedPoolApiRecord): SavedPoolEntry {
  return {
    id: row.pool_id,
    name: row.pool_name,
    status: row.status,
    tvl: row.tvl,
    asset: row.asset,
    participantCount: row.participant_count,
    expectedYield: row.expected_yield,
    prize: row.prize ?? undefined,
    opensAt: row.opens_at,
    locksAt: row.locks_at,
    drawsAt: row.draws_at,
    walletAddress: row.wallet_address,
    ...(typeof row.version === "number" ? { version: row.version } : {}),
    savedAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function poolToPayload(pool: PoolSummary) {
  return {
    pool_id: pool.id,
    pool_name: pool.name,
    status: pool.status,
    tvl: pool.tvl,
    asset: pool.asset,
    participant_count: pool.participantCount,
    expected_yield: pool.expectedYield,
    prize: pool.prize ?? null,
    opens_at: pool.opensAt,
    locks_at: pool.locksAt,
    draws_at: pool.drawsAt,
  };
}

function toTransactionStatus(row: ActionApiRecord): TransactionStatusView {
  const payload = row.action_payload ?? {};
  const poolId = typeof payload.poolId === "string"
    ? payload.poolId
    : typeof payload.vault_id === "string"
      ? payload.vault_id
      : null;
  const amount = typeof payload.amount === "string" ? payload.amount : null;

  return {
    id: row.id,
    walletAddress: row.wallet_address,
    actionType: row.action_type,
    poolId,
    amount,
    status: row.status,
    txHash: row.tx_hash,
    errorCode: row.error_code,
    errorDetail: row.error_detail,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    submittedAt: row.submitted_at,
    confirmedAt: row.confirmed_at,
  };
}

async function parseJsonResponse<T>(res: Response, fallback: string): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
    throw new VaultApiError(body.error?.message ?? `${fallback} (${res.status})`, res.status);
  }
  return res.json() as Promise<T>;
}

export class VaultApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "VaultApiError";
  }
}

export class VaultApiClient {
  readonly baseUrl: string;

  constructor(baseUrl = "/api") {
    this.baseUrl = baseUrl.replace(/\/$/, "");
  }

  private url(path: string, params?: URLSearchParams): string {
    const query = params ? `?${params.toString()}` : "";
    return `${this.baseUrl}${path}${query}`;
  }

  async listPools(options?: { signal?: AbortSignal }): Promise<PoolSummary[]> {
    const body = await parseJsonResponse<ApiEnvelope<PoolSummary[]>>(
      await fetch(this.url("/pools"), { signal: options?.signal }),
      "Pool discovery request failed",
    );
    return body.data.map((pool) => {
      const raw = pool as PoolSummary & Record<string, unknown>;
      return {
        ...pool,
        riskTier: pool.riskTier ?? (raw.risk_tier as string | undefined),
        strategy: pool.strategy ?? (raw.strategy_name as string | undefined),
        lockupDays: pool.lockupDays ?? (raw.lockup_days as number | undefined),
        feeBps: pool.feeBps ?? (raw.fee_bps as number | undefined),
        acceptedAsset: pool.acceptedAsset ?? (raw.accepted_asset as string | undefined),
        operationalStatus: pool.operationalStatus ?? (raw.operational_status as string | undefined),
        metadataVersion: pool.metadataVersion ?? (raw.metadata_version as number | undefined),
      };
    });

  }

  async listVaultMetadata(options?: { signal?: AbortSignal }): Promise<VaultMetadataRecord[]> {
    const body = await parseJsonResponse<ApiEnvelope<VaultMetadataRecord[]>>(
      await fetch(this.url("/vault-metadata"), { signal: options?.signal }),
      "Vault metadata request failed",
    );
    return body.data;
  }

  async getPortfolioSummary(walletAddress: string, options?: { signal?: AbortSignal }): Promise<PortfolioSummary> {
    const params = new URLSearchParams({ wallet: walletAddress });
    const body = await parseJsonResponse<ApiEnvelope<PortfolioSummary>>(
      await fetch(this.url("/portfolio/summary", params), { signal: options?.signal }),
      "Portfolio summary request failed",
    );
    return body.data;
  }

  async listPrizeViews(walletAddress?: string | null, options?: { signal?: AbortSignal }): Promise<RewardHistoryEntry[]> {
    const params = walletAddress ? new URLSearchParams({ wallet: walletAddress }) : undefined;
    const body = await parseJsonResponse<ApiEnvelope<RewardHistoryEntry[]>>(
      await fetch(this.url("/prizes", params), { signal: options?.signal }),
      "Prize views request failed",
    );
    return body.data;
  }

  async getTransactionStatus(actionId: string, options?: { signal?: AbortSignal }): Promise<TransactionStatusView> {
    const body = await parseJsonResponse<ApiEnvelope<ActionApiRecord>>(
      await fetch(this.url(`/actions/${encodeURIComponent(actionId)}`), { signal: options?.signal }),
      "Transaction status request failed",
    );
    return toTransactionStatus(body.data);
  }

  async listSavedPools(walletAddress: string, options?: { signal?: AbortSignal }): Promise<SavedPoolEntry[]> {
    const params = new URLSearchParams({ wallet: walletAddress });
    const body = await parseJsonResponse<ApiEnvelope<SavedPoolApiRecord[]>>(
      await fetch(this.url("/saved-pools", params), { signal: options?.signal }),
      "Saved pools request failed",
    );
    return body.data.map(toSavedPoolEntry);
  }

  async savePool(walletAddress: string, pool: PoolSummary, options?: { signal?: AbortSignal }): Promise<SavedPoolEntry> {
    const body = await parseJsonResponse<ApiEnvelope<{ saved: SavedPoolApiRecord }>>(
      await fetch(this.url("/saved-pools"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet_address: walletAddress, pool: poolToPayload(pool) }),
        signal: options?.signal,
      }),
      "Saving pool failed",
    );
    return toSavedPoolEntry(body.data.saved);
  }

  async editSavedPool(
    poolId: string,
    baseVersion: number,
    changes: SavedPoolEditChanges,
    options: { sessionToken: string; clientId: string; editedAt?: string; signal?: AbortSignal },
  ): Promise<SavedPoolEditResponse> {
    if (!poolId.trim()) throw new Error("A saved pool ID is required.");
    if (!Number.isSafeInteger(baseVersion) || baseVersion < 0) {
      throw new Error("A valid saved-pool version is required; refresh the list and retry.");
    }
    if (!options.sessionToken.trim()) throw new Error("A wallet session is required to edit saved pools.");
    if (!options.clientId.trim()) throw new Error("A client ID is required to identify this editing tab.");

    const payloadChanges = {
      ...(changes.name !== undefined ? { pool_name: changes.name } : {}),
      ...(changes.status !== undefined ? { status: changes.status } : {}),
      ...(changes.tvl !== undefined ? { tvl: changes.tvl } : {}),
      ...(changes.asset !== undefined ? { asset: changes.asset } : {}),
      ...(changes.participantCount !== undefined ? { participant_count: changes.participantCount } : {}),
      ...(changes.expectedYield !== undefined ? { expected_yield: changes.expectedYield } : {}),
      ...(changes.prize !== undefined ? { prize: changes.prize } : {}),
      ...(changes.opensAt !== undefined ? { opens_at: changes.opensAt } : {}),
      ...(changes.locksAt !== undefined ? { locks_at: changes.locksAt } : {}),
      ...(changes.drawsAt !== undefined ? { draws_at: changes.drawsAt } : {}),
    };
    if (Object.keys(payloadChanges).length === 0) {
      throw new Error("At least one saved-pool field must be changed.");
    }

    const body = await parseJsonResponse<ApiEnvelope<{
      saved: SavedPoolApiRecord;
      resolution: SavedPoolEditResolution;
    }>>(
      await fetch(this.url(`/saved-pools/${encodeURIComponent(poolId)}`), {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${options.sessionToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          base_version: baseVersion,
          client_id: options.clientId,
          edited_at: options.editedAt ?? new Date().toISOString(),
          changes: payloadChanges,
        }),
        signal: options.signal,
      }),
      "Editing saved pool failed",
    );
    return {
      saved: toSavedPoolEntry(body.data.saved),
      resolution: body.data.resolution,
    };
  }

  async unsavePool(walletAddress: string, poolId: string, options?: { signal?: AbortSignal }): Promise<number> {
    const params = new URLSearchParams({ wallet: walletAddress });
    const body = await parseJsonResponse<ApiEnvelope<{ deleted: number }>>(
      await fetch(this.url(`/saved-pools/${encodeURIComponent(poolId)}`, params), { method: "DELETE", signal: options?.signal }),
      "Removing saved pool failed",
    );
    return body.data.deleted;
  }

  async exportActivity(options: { wallet: string; format: "json" | "csv"; from?: string; to?: string; signal?: AbortSignal }): Promise<Blob> {
    const params = new URLSearchParams({ wallet: options.wallet, format: options.format });
    if (options.from) params.set("from", options.from);
    if (options.to) params.set("to", options.to);

    const res = await fetch(this.url("/actions/export", params), { signal: options.signal });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
      throw new Error(body.error?.message ?? `Export failed (${res.status})`);
    }
    return res.blob();
  }
}

export function isTerminalTransaction(status: TransactionStatus): boolean {
  return ["confirmed", "reverted", "failed", "orphaned"].includes(status);
}
