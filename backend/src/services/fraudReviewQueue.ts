import { assessActionRisk, type ActionRiskAssessment } from "./actionRiskScoring.js";
import type { ActionRecord } from "../types.js";

export type FraudReviewStatus = "PENDING_REVIEW" | "APPROVED" | "REJECTED";
export type FraudReviewerRole = "USER" | "MAINTAINER" | "ADMIN" | "SYSTEM";

export interface FraudActor {
  id: string;
  role: FraudReviewerRole;
}

export interface FraudSignal {
  code: string;
  severity: "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  description: string;
}

export interface FraudEvidenceBundle {
  actionType: ActionRecord["actionType"];
  riskAssessment: ActionRiskAssessment;
  signals: FraudSignal[];
  /** Private fields are redacted when viewed by non-maintainers. */
  actorAddress: string;
  rawPayloadSummary: string | null;
  redacted: boolean;
}

export interface FraudAuditEntry {
  timestamp: string;
  actorId: string;
  actorRole: FraudReviewerRole;
  decision: "QUEUED" | "APPROVED" | "REJECTED";
  reason: string;
}

export interface FraudReviewItem {
  reviewId: string;
  actionId: string;
  status: FraudReviewStatus;
  riskScore: number;
  queuedAt: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  evidence: FraudEvidenceBundle;
  auditHistory: FraudAuditEntry[];
}

export interface EnqueueEvaluationInput {
  actionId: string;
  actionType: ActionRecord["actionType"];
  status: ActionRecord["status"];
  retryCount: number;
  errorCode?: string | null;
  actorAddress: string;
  amountStroops?: bigint;
  highImpactThresholdStroops?: bigint;
  rawPayloadSummary?: string;
  idempotencyKey?: string;
}

export class FraudReviewValidationError extends Error {
  readonly code = "FRAUD_REVIEW_VALIDATION_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "FraudReviewValidationError";
  }
}

export class FraudReviewConflictError extends Error {
  readonly code = "FRAUD_REVIEW_CONFLICT";
  constructor(message: string) {
    super(message);
    this.name = "FraudReviewConflictError";
  }
}

export class FraudReviewAuthorizationError extends Error {
  readonly code = "FRAUD_REVIEW_UNAUTHORIZED";
  constructor(message: string) {
    super(message);
    this.name = "FraudReviewAuthorizationError";
  }
}

function maskAddress(address: string): string {
  if (address.length <= 10) return "***";
  return `${address.slice(0, 4)}...${address.slice(-4)}`;
}

export class FraudReviewQueueService {
  private readonly items = new Map<string, FraudReviewItem>();
  private readonly byActionId = new Map<string, string>();
  private readonly decisionIdempotency = new Map<string, FraudReviewItem>();
  private seq = 0;

  evaluateAndQueue(
    input: EnqueueEvaluationInput,
    now: Date = new Date(),
  ): { queued: boolean; item: FraudReviewItem | null; risk: ActionRiskAssessment } {
    const actionId = input.actionId?.trim();
    if (!actionId) throw new FraudReviewValidationError("actionId is required");
    if (!input.actorAddress?.trim()) throw new FraudReviewValidationError("actorAddress is required");

    const existingId = this.byActionId.get(actionId);
    if (existingId) {
      const existing = this.items.get(existingId)!;
      return { queued: true, item: this.cloneItem(existing, false), risk: existing.evidence.riskAssessment };
    }

    const risk = assessActionRisk({
      actionType: input.actionType,
      status: input.status,
      retryCount: input.retryCount,
      errorCode: input.errorCode ?? null,
    });

    const signals: FraudSignal[] = risk.factors.map((f) => ({
      code: f.code,
      severity: f.points >= 30 ? "CRITICAL" : f.points >= 20 ? "HIGH" : "MEDIUM",
      description: f.explanation,
    }));

    const threshold = input.highImpactThresholdStroops ?? 10_000_000_000n; // 1,000 XLM default
    const isHighValue = input.amountStroops !== undefined && input.amountStroops >= threshold;
    if (isHighValue) {
      signals.push({
        code: "high_value_impact",
        severity: "HIGH",
        description: "Action amount meets or exceeds high-impact review threshold.",
      });
    }

    const shouldQueue = risk.requiresReview || isHighValue;
    if (!shouldQueue) {
      return { queued: false, item: null, risk };
    }

    this.seq += 1;
    const reviewId = `fraud-rev-${this.seq}`;
    const iso = now.toISOString();
    const effectiveScore = isHighValue ? Math.min(100, Math.max(risk.score, 60)) : risk.score;

    const item: FraudReviewItem = {
      reviewId,
      actionId,
      status: "PENDING_REVIEW",
      riskScore: effectiveScore,
      queuedAt: iso,
      resolvedAt: null,
      resolvedBy: null,
      evidence: {
        actionType: input.actionType,
        riskAssessment: risk,
        signals,
        actorAddress: input.actorAddress,
        rawPayloadSummary: input.rawPayloadSummary ?? null,
        redacted: false,
      },
      auditHistory: [
        {
          timestamp: iso,
          actorId: "system",
          actorRole: "SYSTEM",
          decision: "QUEUED",
          reason: `Queued with risk score ${effectiveScore}`,
        },
      ],
    };

    this.items.set(reviewId, item);
    this.byActionId.set(actionId, reviewId);
    return { queued: true, item: this.cloneItem(item, false), risk };
  }

  listQueue(actor: FraudActor, status?: FraudReviewStatus): FraudReviewItem[] {
    const isPrivileged = actor.role === "MAINTAINER" || actor.role === "ADMIN" || actor.role === "SYSTEM";
    return [...this.items.values()]
      .filter((item) => !status || item.status === status)
      .sort(
        (a, b) =>
          b.riskScore - a.riskScore ||
          a.queuedAt.localeCompare(b.queuedAt) ||
          a.reviewId.localeCompare(b.reviewId),
      )
      .map((item) => this.cloneItem(item, !isPrivileged));
  }

  resolveReview(
    actor: FraudActor,
    reviewId: string,
    decision: { outcome: "APPROVED" | "REJECTED"; reason: string; idempotencyKey?: string },
    now: Date = new Date(),
  ): { item: FraudReviewItem; alreadyProcessed: boolean } {
    if (actor.role !== "MAINTAINER" && actor.role !== "ADMIN") {
      throw new FraudReviewAuthorizationError("Only maintainers or admins may resolve fraud review items");
    }
    const reason = decision.reason?.trim();
    if (!reason) throw new FraudReviewValidationError("Resolution reason is required");

    const idemKey = decision.idempotencyKey?.trim()
      ? `${reviewId}:${decision.idempotencyKey.trim()}`
      : null;
    if (idemKey && this.decisionIdempotency.has(idemKey)) {
      const cached = this.decisionIdempotency.get(idemKey)!;
      if (cached.status !== decision.outcome) {
        throw new FraudReviewConflictError(
          `Review ${reviewId} already resolved as ${cached.status} for idempotencyKey ${decision.idempotencyKey}`,
        );
      }
      return { item: this.cloneItem(cached, false), alreadyProcessed: true };
    }

    const item = this.items.get(reviewId);
    if (!item) throw new FraudReviewValidationError(`Unknown reviewId: ${reviewId}`);
    if (item.status !== "PENDING_REVIEW") {
      throw new FraudReviewConflictError(`Review ${reviewId} is already resolved (${item.status})`);
    }

    const iso = now.toISOString();
    item.status = decision.outcome;
    item.resolvedAt = iso;
    item.resolvedBy = actor.id;
    item.auditHistory.push({
      timestamp: iso,
      actorId: actor.id,
      actorRole: actor.role,
      decision: decision.outcome,
      reason,
    });

    if (idemKey) this.decisionIdempotency.set(idemKey, item);
    return { item: this.cloneItem(item, false), alreadyProcessed: false };
  }

  private cloneItem(item: FraudReviewItem, redactPrivate: boolean): FraudReviewItem {
    return {
      ...item,
      evidence: {
        ...item.evidence,
        actorAddress: redactPrivate ? maskAddress(item.evidence.actorAddress) : item.evidence.actorAddress,
        rawPayloadSummary: redactPrivate ? null : item.evidence.rawPayloadSummary,
        redacted: redactPrivate,
      },
      auditHistory: item.auditHistory.map((e) => ({ ...e })),
    };
  }
}
