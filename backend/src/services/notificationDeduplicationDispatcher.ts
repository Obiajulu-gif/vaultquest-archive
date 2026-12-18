import { createHmac, timingSafeEqual } from "node:crypto";
import { hasPermission, type Role } from "../../../lib/rbac.js";
import { generateDeliveryReceipt, type DeliveryReceipt } from "./notificationDeliveryReceipts.js";

export interface NotificationDispatchInput {
  notificationId: string;
  dedupeKey: string;
  recipientWallet: string;
  deliveryMethod: "push" | "email" | "webhook" | "in-app";
  payload: Record<string, unknown>;
}

export interface DispatchOutcome {
  status: "delivered" | "exhausted";
  deduplicated: boolean;
  attempts: number;
  receipt: DeliveryReceipt | null;
  lastError: string | null;
}

export class NotificationAuthorizationError extends Error {
  readonly code = "NOTIFICATION_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "NotificationAuthorizationError";
  }
}

export class NotificationValidationError extends Error {
  readonly code = "NOTIFICATION_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "NotificationValidationError";
  }
}

export function verifyDeliveryReceiptSignature(receipt: DeliveryReceipt, secret: string): boolean {
  const payload = JSON.stringify({
    id: receipt.id,
    notificationId: receipt.notificationId,
    deliveryAttemptNumber: receipt.deliveryAttemptNumber,
    deliveredAt: receipt.deliveredAt.toISOString(),
    deliveryMethod: receipt.deliveryMethod,
    recipientAddress: receipt.recipientAddress,
    metadata: receipt.metadata ?? {},
  });
  const expected = Buffer.from(createHmac("sha256", secret).update(payload).digest("hex"));
  const actual = Buffer.from(receipt.signature);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/**
 * Windowed notification deduplicator with HMAC-signed delivery receipts,
 * bounded channel retries, and RBAC authorization (#1230).
 */
export class NotificationDeduplicationDispatcher {
  private readonly deliveredByDedupeKey = new Map<
    string,
    { expiresAtMs: number; receipt: DeliveryReceipt; attempts: number }
  >();

  constructor(
    private readonly signingSecret: string,
    private readonly dedupeWindowMs = 15 * 60 * 1000,
  ) {
    if (!signingSecret || signingSecret.length < 16) {
      throw new NotificationValidationError("signingSecret must be at least 16 characters");
    }
  }

  async dispatch(
    actor: { id: string; role: Role; walletAddress?: string },
    input: NotificationDispatchInput,
    transport: (input: NotificationDispatchInput, attempt: number) => Promise<void>,
    options: { maxAttempts?: number; nowMs?: number } = {},
  ): Promise<DispatchOutcome> {
    if (!actor?.id?.trim()) {
      throw new NotificationAuthorizationError("Authenticated actor is required");
    }
    const isMaintainer = hasPermission([actor.role], "admin.audit.write");
    if (!isMaintainer && actor.walletAddress !== input.recipientWallet) {
      throw new NotificationAuthorizationError(
        "Callers without maintainer privileges may only dispatch or inspect notifications for their own wallet",
      );
    }

    const dedupeKey = input.dedupeKey?.trim();
    const notificationId = input.notificationId?.trim();
    const recipientWallet = input.recipientWallet?.trim();
    if (!dedupeKey || !notificationId || !recipientWallet) {
      throw new NotificationValidationError("notificationId, dedupeKey, and recipientWallet are required");
    }

    const nowMs = options.nowMs ?? Date.now();
    const scopedKey = `${recipientWallet}:${input.deliveryMethod}:${dedupeKey}`;
    const existing = this.deliveredByDedupeKey.get(scopedKey);
    if (existing && existing.expiresAtMs > nowMs) {
      return {
        status: "delivered",
        deduplicated: true,
        attempts: existing.attempts,
        receipt: existing.receipt,
        lastError: null,
      };
    }

    const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    let attempts = 0;
    let lastError: string | null = null;

    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        await transport(input, attempts);
        const receipt = generateDeliveryReceipt(
          {
            notificationId,
            deliveryAttemptNumber: attempts,
            deliveryMethod: input.deliveryMethod,
            recipientAddress: recipientWallet,
            metadata: { dedupeKey },
          },
          this.signingSecret,
        );
        this.deliveredByDedupeKey.set(scopedKey, {
          expiresAtMs: nowMs + this.dedupeWindowMs,
          receipt,
          attempts,
        });
        return {
          status: "delivered",
          deduplicated: false,
          attempts,
          receipt,
          lastError: null,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      status: "exhausted",
      deduplicated: false,
      attempts,
      receipt: null,
      lastError,
    };
  }
}
