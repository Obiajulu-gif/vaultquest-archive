import { hasPermission, type Role } from "../../../lib/rbac.js";
import type {
  SecurityEventType,
  SecurityRevocationInput,
  SecurityRevocationResult,
  SecurityRevocationService,
} from "./securityRevocationService.js";

export interface SecurityEventInvalidationRequest {
  eventId: string;
  walletAddress: string;
  reason: SecurityEventType;
  network?: string;
  detail?: string;
  maxIdleMs?: number;
  issuedBeforeMs?: number;
}

export interface SecurityEventInvalidationReceipt {
  eventId: string;
  walletAddress: string;
  reason: SecurityEventType;
  revokedCount: number;
  revokedBeforeMs: number;
  revokedAt: string;
  noOp: boolean;
  alreadyProcessed: boolean;
}

export class SecurityEventInvalidationValidationError extends Error {
  readonly code = "SECURITY_INVALIDATION_INVALID_INPUT";
  constructor(message: string) {
    super(message);
    this.name = "SecurityEventInvalidationValidationError";
  }
}

export class SecurityEventInvalidationConflictError extends Error {
  readonly code = "SECURITY_INVALIDATION_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "SecurityEventInvalidationConflictError";
  }
}

export class SecurityEventInvalidationAuthorizationError extends Error {
  readonly code = "SECURITY_INVALIDATION_FORBIDDEN";
  constructor(message: string) {
    super(message);
    this.name = "SecurityEventInvalidationAuthorizationError";
  }
}

interface StoredEventFingerprint {
  walletAddress: string;
  reason: SecurityEventType;
  network?: string;
  receipt: Omit<SecurityEventInvalidationReceipt, "alreadyProcessed">;
}

/**
 * Coordinates idempotent, retry-safe security-event session invalidation
 * across both persistent `SecurityRevocationService` sessions and monotonic
 * per-wallet `revokedBeforeMs` watermarks (#1233).
 */
export class SecurityEventInvalidationCoordinator {
  private readonly receipts = new Map<string, StoredEventFingerprint>();
  private readonly walletWatermarks = new Map<string, number>();

  constructor(private readonly revocationService?: Pick<SecurityRevocationService, "revokeForSecurityEvent">) {}

  async invalidate(
    actor: { id: string; role: Role; walletAddress?: string },
    req: SecurityEventInvalidationRequest,
    options: { nowMs?: number; maxAttempts?: number } = {},
  ): Promise<SecurityEventInvalidationReceipt> {
    if (!actor?.id?.trim()) {
      throw new SecurityEventInvalidationAuthorizationError("Authentication required");
    }

    const eventId = req.eventId?.trim();
    const walletAddress = req.walletAddress?.trim();
    if (!eventId || !walletAddress) {
      throw new SecurityEventInvalidationValidationError("eventId and walletAddress are required");
    }
    if (req.maxIdleMs !== undefined && (!Number.isFinite(req.maxIdleMs) || req.maxIdleMs <= 0)) {
      throw new SecurityEventInvalidationValidationError("maxIdleMs must be a positive number");
    }

    const canAdminRevoke = hasPermission([actor.role], "admin.recovery.write");
    if (!canAdminRevoke && actor.walletAddress !== walletAddress) {
      throw new SecurityEventInvalidationAuthorizationError(
        "Only maintainers or the owning wallet may invalidate sessions for this wallet",
      );
    }

    const existing = this.receipts.get(eventId);
    if (existing) {
      if (
        existing.walletAddress !== walletAddress ||
        existing.reason !== req.reason ||
        existing.network !== req.network
      ) {
        throw new SecurityEventInvalidationConflictError(
          `Security eventId "${eventId}" was already processed with different parameters`,
        );
      }
      return { ...existing.receipt, alreadyProcessed: true };
    }

    const nowMs = options.nowMs ?? Date.now();
    const watermarkTarget = req.issuedBeforeMs ?? nowMs;
    const prevWatermark = this.walletWatermarks.get(walletAddress) ?? 0;
    const effectiveWatermark = Math.max(prevWatermark, watermarkTarget);

    let revokedCount = 0;
    let revokedAt = new Date(nowMs).toISOString();
    let noOp = false;

    if (this.revocationService) {
      const input: SecurityRevocationInput = {
        walletAddress,
        reason: req.reason,
        actor: actor.id,
        ...(req.network ? { network: req.network } : {}),
        ...(req.detail ? { detail: req.detail } : {}),
        ...(req.maxIdleMs != null ? { maxIdleMs: req.maxIdleMs } : {}),
      };
      const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
      const res = await this.withRetry(() => this.revocationService!.revokeForSecurityEvent(input), maxAttempts);
      revokedCount = res.revokedCount;
      revokedAt = res.revokedAt;
      noOp = res.noOp;
    }

    this.walletWatermarks.set(walletAddress, effectiveWatermark);

    const receipt: Omit<SecurityEventInvalidationReceipt, "alreadyProcessed"> = {
      eventId,
      walletAddress,
      reason: req.reason,
      revokedCount,
      revokedBeforeMs: effectiveWatermark,
      revokedAt,
      noOp,
    };

    this.receipts.set(eventId, {
      walletAddress,
      reason: req.reason,
      network: req.network,
      receipt,
    });

    return { ...receipt, alreadyProcessed: false };
  }

  isSessionValid(walletAddress: string, issuedAtMs: number): boolean {
    const watermark = this.walletWatermarks.get(walletAddress);
    if (watermark === undefined) return true;
    return issuedAtMs >= watermark;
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
