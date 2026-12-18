import { describe, expect, it } from "vitest";
import {
  FraudReviewAuthorizationError,
  FraudReviewConflictError,
  FraudReviewQueueService,
  FraudReviewValidationError,
} from "../src/services/fraudReviewQueue.js";

describe("FraudReviewQueueService (#836)", () => {
  const maintainer = { id: "maint-1", role: "MAINTAINER" as const };
  const user = { id: "user-1", role: "USER" as const };
  const addr = "GD5DQ6KQZYZTR433567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";

  it("normal action: low-risk deposit bypasses the fraud review queue", () => {
    const queue = new FraudReviewQueueService();
    const res = queue.evaluateAndQueue({
      actionId: "act-low",
      actionType: "deposit",
      status: "pending",
      retryCount: 0,
      actorAddress: addr,
      amountStroops: 1_000_000n,
    });
    expect(res.queued).toBe(false);
    expect(res.item).toBeNull();
    expect(queue.listQueue(maintainer)).toHaveLength(0);
  });

  it("queued, approved, rejected, and duplicate review lifecycle with deterministic ordering", () => {
    const queue = new FraudReviewQueueService();

    const high = queue.evaluateAndQueue({
      actionId: "act-high",
      actionType: "withdraw",
      status: "failed",
      retryCount: 2,
      errorCode: "UNAUTHORIZED",
      actorAddress: addr,
      rawPayloadSummary: "secret-memo-xyz",
    });
    expect(high.queued).toBe(true);
    expect(high.item?.status).toBe("PENDING_REVIEW");

    const approved = queue.resolveReview(maintainer, high.item!.reviewId, {
      outcome: "APPROVED",
      reason: "verified hardware signature",
      idempotencyKey: "res-1",
    });
    expect(approved.item.status).toBe("APPROVED");
    expect(approved.item.auditHistory).toHaveLength(2);

    // Idempotent duplicate review with same key
    const dupIdem = queue.resolveReview(maintainer, high.item!.reviewId, {
      outcome: "APPROVED",
      reason: "verified hardware signature",
      idempotencyKey: "res-1",
    });
    expect(dupIdem.alreadyProcessed).toBe(true);

    // Duplicate review without idempotency key conflicts
    expect(() =>
      queue.resolveReview(maintainer, high.item!.reviewId, {
        outcome: "REJECTED",
        reason: "late reject",
      }),
    ).toThrow(FraudReviewConflictError);

    // Rejected review path
    const high2 = queue.evaluateAndQueue({
      actionId: "act-reject",
      actionType: "compensating",
      status: "pending",
      retryCount: 2,
      actorAddress: addr,
    });
    const rejected = queue.resolveReview(maintainer, high2.item!.reviewId, {
      outcome: "REJECTED",
      reason: "suspicious velocity",
    });
    expect(rejected.item.status).toBe("REJECTED");
  });

  it("redacts private evidence for non-maintainers and enforces authorization/validation", () => {
    const queue = new FraudReviewQueueService();
    const res = queue.evaluateAndQueue({
      actionId: "act-priv",
      actionType: "withdraw",
      status: "pending",
      retryCount: 0,
      actorAddress: addr,
      amountStroops: 20_000_000_000n,
      rawPayloadSummary: "private-user-note",
    });

    const userView = queue.listQueue(user);
    expect(userView[0].evidence.redacted).toBe(true);
    expect(userView[0].evidence.actorAddress).not.toBe(addr);
    expect(userView[0].evidence.rawPayloadSummary).toBeNull();

    const maintView = queue.listQueue(maintainer);
    expect(maintView[0].evidence.redacted).toBe(false);
    expect(maintView[0].evidence.rawPayloadSummary).toBe("private-user-note");

    expect(() =>
      queue.resolveReview(user, res.item!.reviewId, { outcome: "APPROVED", reason: "self-approve" }),
    ).toThrow(FraudReviewAuthorizationError);

    expect(() =>
      queue.evaluateAndQueue({
        actionId: "",
        actionType: "deposit",
        status: "pending",
        retryCount: 0,
        actorAddress: addr,
      }),
    ).toThrow(FraudReviewValidationError);
  });
});
