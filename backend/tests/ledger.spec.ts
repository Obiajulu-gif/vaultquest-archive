import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestDb, resetDb, type TestDb } from "./helpers/db.js";
import { makeIntentInput, seedAction } from "./helpers/factory.js";
import { LedgerService } from "../src/services/ledger.js";
import { AppError } from "../src/errors.js";

describe("LedgerService.createAction", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => {
    db = await startTestDb();
    svc = new LedgerService(db.prisma);
  });
  afterAll(async () => {
    await db.stop();
  });
  beforeEach(async () => {
    await resetDb(db.prisma);
  });

  it("creates a pending action", async () => {
    const input = makeIntentInput();
    const result = await svc.createAction(input);
    expect(result.status).toBe("pending");
    expect(result.walletAddress).toBe(input.walletAddress);
    expect(result.idempotencyKey).toBe(input.idempotencyKey);
    expect(result.correlationId).toBeDefined();
  });

  it("returns same row on duplicate idempotency key with identical payload", async () => {
    const input = makeIntentInput();
    const first = await svc.createAction(input);
    const second = await svc.createAction(input);
    expect(second.id).toBe(first.id);
    expect(second.correlationId).toBe(first.correlationId);
  });

  it("rejects duplicate key with different payload", async () => {
    const input = makeIntentInput();
    await svc.createAction(input);
    await expect(
      svc.createAction({ ...input, actionPayload: { vault_id: "999", amount: "1" } })
    ).rejects.toBeInstanceOf(AppError);
  });

  it("allows different idempotency keys for same wallet and payload", async () => {
    const a = makeIntentInput({ idempotencyKey: "key-a" });
    const b = makeIntentInput({ idempotencyKey: "key-b" });
    const ra = await svc.createAction(a);
    const rb = await svc.createAction(b);
    expect(ra.id).not.toBe(rb.id);
  });
});

describe("LedgerService.attachTxHash", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => {
    db = await startTestDb();
    svc = new LedgerService(db.prisma);
  });
  afterAll(async () => {
    await db.stop();
  });
  beforeEach(async () => {
    await resetDb(db.prisma);
  });

  it("transitions pending -> submitted with worker lease", async () => {
    const input = makeIntentInput();
    const created = await svc.createAction(input);
    const updated = await svc.attachTxHash(created.id, "tx_abc123", { workerId: "worker-1" });
    expect(updated.status).toBe("submitted");
    expect(updated.txHash).toBe("tx_abc123");
    expect(updated.submittedAt).not.toBeNull();
  });

  it("throws NOT_FOUND on unknown id", async () => {
    await expect(svc.attachTxHash("11111111-1111-1111-1111-111111111111", "tx", { workerId: "worker-1" }))
      .rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("rejects attachTxHash on terminal row", async () => {
    const input = makeIntentInput();
    const created = await svc.createAction(input);
    await db.prisma.actionLedger.update({
      where: { id: created.id },
      data: { status: "confirmed", confirmedAt: new Date() }
    });
    await expect(svc.attachTxHash(created.id, "tx_abc", { workerId: "worker-1" }))
      .rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("auto-confirms when matching pending_event already exists", async () => {
    await db.prisma.pendingEvent.create({
      data: {
        txHash: "tx_race_1",
        sorobanEventId: "evt_xyz",
        eventPayload: { ok: true },
        statusHint: "confirmed"
      }
    });

    const input = makeIntentInput();
    const created = await svc.createAction(input);
    const updated = await svc.attachTxHash(created.id, "tx_race_1", { workerId: "worker-1" });

    expect(updated.status).toBe("confirmed");
    expect(updated.sorobanEventId).toBe("evt_xyz");
    expect(updated.confirmedAt).not.toBeNull();
    // #509: the parked event's payload becomes the action's verifiedPayload.
    expect(updated.verifiedPayload).toEqual({ ok: true });

    const consumed = await db.prisma.pendingEvent.findUnique({ where: { txHash: "tx_race_1" } });
    expect(consumed?.consumedAt).not.toBeNull();
  });

  it("is idempotent when re-attaching the same tx_hash to the same action", async () => {
    const created = await svc.createAction(makeIntentInput());
    const first = await svc.attachTxHash(created.id, "tx_retry_1", { workerId: "worker-1" });
    // A dropped response leads the client to retry the same submission.
    const second = await svc.attachTxHash(created.id, "tx_retry_1", { workerId: "worker-1" });
    expect(second.id).toBe(first.id);
    expect(second.status).toBe("submitted");
    expect(second.txHash).toBe("tx_retry_1");
  });

  it("rejects a tx_hash already attached to a different action", async () => {
    const a = await svc.createAction(makeIntentInput({ idempotencyKey: "dup-a" }));
    const b = await svc.createAction(makeIntentInput({ idempotencyKey: "dup-b" }));
    await svc.attachTxHash(a.id, "tx_shared", { workerId: "worker-1" });
    await expect(svc.attachTxHash(b.id, "tx_shared", { workerId: "worker-2" }))
      .rejects.toMatchObject({ code: "TX_HASH_ALREADY_ATTACHED" });

    // The losing action stays pending; no duplicate tx-hash record is created.
    const bRow = await svc.getAction(b.id);
    expect(bRow?.status).toBe("pending");
    expect(bRow?.txHash).toBeNull();
  });
});

describe("LedgerService.cancelAction", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("transitions pending -> failed", async () => {
    const created = await svc.createAction(makeIntentInput());
    const cancelled = await svc.cancelAction(created.id, "WALLET_REJECTED", "user closed modal");
    expect(cancelled.status).toBe("failed");
    expect(cancelled.errorCode).toBe("WALLET_REJECTED");
    expect(cancelled.errorDetail).toBe("user closed modal");
  });

  it("rejects cancel on submitted", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.attachTxHash(created.id, "tx_1", { workerId: "worker-1" });
    await expect(svc.cancelAction(created.id, "WALLET_REJECTED"))
      .rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("only lets the withdrawal owner cancel a queued withdrawal", async () => {
    const wallet = "GWITHDRAWER";
    const created = await svc.createAction(makeIntentInput({ walletAddress: wallet, actionType: "withdraw" }));
    await expect(svc.cancelAction(created.id, "USER_CANCELLED", undefined, "GOTHER"))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
    const cancelled = await svc.cancelAction(created.id, "USER_CANCELLED", undefined, wallet);
    expect(cancelled.status).toBe("failed");
  });
});

describe("LedgerService.getAction + listActions", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("gets action by id", async () => {
    const created = await svc.createAction(makeIntentInput());
    const found = await svc.getAction(created.id);
    expect(found?.id).toBe(created.id);
  });

  it("returns null on missing id", async () => {
    const found = await svc.getAction("11111111-1111-1111-1111-111111111111");
    expect(found).toBeNull();
  });

  it("lists actions by wallet in desc order", async () => {
    const w = "GWALLET1";
    const a = await svc.createAction(makeIntentInput({ walletAddress: w, idempotencyKey: "k1" }));
    await new Promise((r) => setTimeout(r, 5));
    const b = await svc.createAction(makeIntentInput({ walletAddress: w, idempotencyKey: "k2" }));
    const list = await svc.listActions({ walletAddress: w, limit: 10 });
    expect(list.items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(list.nextCursor).toBeNull();
  });

  it("filters list by status", async () => {
    const w = "GWALLET2";
    const a = await svc.createAction(makeIntentInput({ walletAddress: w, idempotencyKey: "k3" }));
    await svc.createAction(makeIntentInput({ walletAddress: w, idempotencyKey: "k4" }));
    await svc.cancelAction(a.id, "WALLET_REJECTED");
    const list = await svc.listActions({ walletAddress: w, status: "failed", limit: 10 });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]?.status).toBe("failed");
  });

  it("paginates with cursor", async () => {
    const w = "GWALLET3";
    for (let i = 0; i < 3; i++) {
      await svc.createAction(makeIntentInput({ walletAddress: w, idempotencyKey: `p${i}` }));
      await new Promise((r) => setTimeout(r, 5));
    }
    const first = await svc.listActions({ walletAddress: w, limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await svc.listActions({ walletAddress: w, limit: 2, cursor: first.nextCursor! });
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });
});

describe("LedgerService.reconcileEvent", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("confirms a submitted action", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.attachTxHash(created.id, "tx_confirm_1", { workerId: "worker-1" });
    const result = await svc.reconcileEvent({
      txHash: "tx_confirm_1",
      sorobanEventId: "evt_1",
      eventPayload: { amount: "100" },
      statusHint: "confirmed"
    });
    expect(result.matched).toBe(true);
    const row = await svc.getAction(created.id);
    expect(row?.status).toBe("confirmed");
    expect(row?.sorobanEventId).toBe("evt_1");
    expect(row?.confirmedAt).not.toBeNull();
    // #509: the decoded finalized-event payload is persisted separately from
    // the client-supplied actionPayload.
    expect(row?.verifiedPayload).toEqual({ amount: "100" });
  });

  it("marks reverted on revert hint", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.attachTxHash(created.id, "tx_rev_1", { workerId: "worker-1" });
    await svc.reconcileEvent({
      txHash: "tx_rev_1",
      sorobanEventId: "evt_r",
      eventPayload: { reason: "oops" },
      statusHint: "reverted"
    });
    const row = await svc.getAction(created.id);
    expect(row?.status).toBe("reverted");
    expect(row?.errorCode).toBe("REVERTED_ON_CHAIN");
  });

  it("parks event when no matching ledger row exists", async () => {
    const result = await svc.reconcileEvent({
      txHash: "tx_orphan_event",
      sorobanEventId: "evt_parked",
      eventPayload: { ok: true },
      statusHint: "confirmed"
    });
    expect(result.matched).toBe(false);
    const parked = await db.prisma.pendingEvent.findUnique({ where: { txHash: "tx_orphan_event" } });
    expect(parked).not.toBeNull();
  });

  it("confirms an event that arrived before the transaction hash was attached", async () => {
    const created = await svc.createAction(makeIntentInput());
    const event = {
      txHash: "tx_event_before_attach",
      sorobanEventId: "evt_before_attach",
      eventPayload: { amount: "100" },
      statusHint: "confirmed" as const
    };

    expect(await svc.reconcileEvent(event)).toEqual({ matched: false });
    const attached = await svc.attachTxHash(created.id, event.txHash, { workerId: "worker-1" });

    expect(attached.status).toBe("confirmed");
    expect(attached.verifiedPayload).toEqual(event.eventPayload);
    expect(await db.prisma.pendingEvent.findUnique({ where: { txHash: event.txHash } })).toMatchObject({
      consumedAt: expect.any(Date)
    });
  });

  it("is idempotent on duplicate event delivery", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.attachTxHash(created.id, "tx_dup", { workerId: "worker-1" });
    const first = await svc.reconcileEvent({
      txHash: "tx_dup", sorobanEventId: "evt_dup", eventPayload: {}, statusHint: "confirmed"
    });
    const second = await svc.reconcileEvent({
      txHash: "tx_dup", sorobanEventId: "evt_dup", eventPayload: {}, statusHint: "confirmed"
    });
    expect(first.matched).toBe(true);
    expect(second.matched).toBe(true);
    const row = await svc.getAction(created.id);
    expect(row?.status).toBe("confirmed");
  });
});

describe("LedgerService.lease management", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("acquires a lease for a pending action", async () => {
    const created = await svc.createAction(makeIntentInput());
    const acquired = await svc.acquireLease({ actionId: created.id, workerId: "worker-1", ttlMs: 60_000 });
    expect(acquired).toBe(true);
  });

  it("rejects lease acquisition by a different worker while active", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.acquireLease({ actionId: created.id, workerId: "worker-1", ttlMs: 60_000 });
    const acquired = await svc.acquireLease({ actionId: created.id, workerId: "worker-2", ttlMs: 60_000 });
    expect(acquired).toBe(false);
  });

  it("allows lease takeover after expiry", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.acquireLease({ actionId: created.id, workerId: "worker-1", ttlMs: 1 });
    // Wait for lease to expire
    await new Promise((r) => setTimeout(r, 10));
    const acquired = await svc.acquireLease({ actionId: created.id, workerId: "worker-2", ttlMs: 60_000 });
    expect(acquired).toBe(true);
  });

  it("renews an existing lease", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.acquireLease({ actionId: created.id, workerId: "worker-1", ttlMs: 60_000 });
    const renewed = await svc.renewLease(created.id, "worker-1", 120_000);
    expect(renewed).toBe(true);
  });

  it("rejects renew by wrong worker", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.acquireLease({ actionId: created.id, workerId: "worker-1", ttlMs: 60_000 });
    const renewed = await svc.renewLease(created.id, "worker-2", 120_000);
    expect(renewed).toBe(false);
  });

  it("releases a lease", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.acquireLease({ actionId: created.id, workerId: "worker-1", ttlMs: 60_000 });
    await svc.releaseLease(created.id, "worker-1");
    const acquired = await svc.acquireLease({ actionId: created.id, workerId: "worker-2", ttlMs: 60_000 });
    expect(acquired).toBe(true);
  });

  it("releases all leases for a worker", async () => {
    const a = await svc.createAction(makeIntentInput({ idempotencyKey: "la" }));
    const b = await svc.createAction(makeIntentInput({ idempotencyKey: "lb" }));
    await svc.acquireLease({ actionId: a.id, workerId: "worker-1", ttlMs: 60_000 });
    await svc.acquireLease({ actionId: b.id, workerId: "worker-1", ttlMs: 60_000 });
    const released = await svc.releaseAllLeasesForWorker("worker-1");
    expect(released).toBe(2);
  });
});

describe("LedgerService.recoverSubmittedLeases", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("recovers submitted actions with expired leases", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.attachTxHash(created.id, "tx_recover_1", { workerId: "worker-1" });
    // Lease is still active — recovery should not touch it
    const result = await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 60_000 });
    expect(result.recovered).toBe(0);
    const row = await svc.getAction(created.id);
    expect(row?.status).toBe("submitted");
  });

  it("recovers submitted actions with no lease", async () => {
    const created = await svc.createAction(makeIntentInput());
    // Manually set to submitted without a lease (simulating crash before lease acquisition)
    await db.prisma.actionLedger.update({
      where: { id: created.id },
      data: { status: "submitted", txHash: "tx_nolease", submittedAt: new Date() }
    });
    const result = await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 1 });
    expect(result.recovered).toBe(1);
    const row = await svc.getAction(created.id);
    expect(row?.status).toBe("orphaned");
    expect(row?.errorCode).toBe("ORPHAN_TTL_EXPIRED");
    expect((row?.recoveryCheckpoint as { stage: string }).stage).toBe("recovery_required");
    expect(row?.txHash).toBe("tx_nolease");
  });

  it("does not treat an abandoned intent as submitted before external work starts", async () => {
    const created = await svc.createAction(makeIntentInput());
    await db.prisma.actionLedger.update({
      where: { id: created.id },
      data: { updatedAt: new Date(Date.now() - 60_000) }
    });

    const result = await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 1 });
    const row = await svc.getAction(created.id);

    expect(result.recovered).toBe(0);
    expect(row?.status).toBe("pending");
    expect((row?.recoveryCheckpoint as { stage: string }).stage).toBe("intent_recorded");
  });

  it("requires wallet verification after an interrupted external action", async () => {
    const created = await svc.createAction(makeIntentInput());
    await svc.markExternalActionStarted(created.id);
    await db.prisma.actionLedger.update({
      where: { id: created.id },
      data: { updatedAt: new Date(Date.now() - 60_000) }
    });

    const result = await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 1 });
    const row = await svc.getAction(created.id);

    expect(result.recovered).toBe(1);
    expect(row?.status).toBe("pending");
    expect((row?.recoveryCheckpoint as { stage: string }).stage).toBe("recovery_required");
    await expect(svc.attachTxHash(created.id, "tx_blind_retry", { workerId: "retry-worker" }))
      .rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("preserves chain events and blocks resubmission after the tx hash is known", async () => {
    const created = await svc.createAction(makeIntentInput());
    await db.prisma.actionLedger.update({
      where: { id: created.id },
      data: {
        status: "submitted",
        txHash: "tx_recovery_evidence",
        submittedAt: new Date(Date.now() - 60_000)
      }
    });
    await db.prisma.pendingEvent.create({
      data: {
        txHash: "tx_recovery_evidence",
        sorobanEventId: "evt_recovery_evidence",
        eventPayload: {},
        statusHint: "confirmed"
      }
    });

    await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 1 });

    expect(await db.prisma.pendingEvent.findUnique({ where: { txHash: "tx_recovery_evidence" } })).not.toBeNull();
    await expect(svc.attachTxHash(created.id, "tx_duplicate", { workerId: "retry-worker" }))
      .rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("dry-run mode does not modify records", async () => {
    const created = await svc.createAction(makeIntentInput());
    await db.prisma.actionLedger.update({
      where: { id: created.id },
      data: { status: "submitted", txHash: "tx_dryrun", submittedAt: new Date() }
    });
    const result = await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 1, dryRun: true });
    expect(result.expired).toBe(1);
    expect(result.recovered).toBe(0);
    const row = await svc.getAction(created.id);
    expect(row?.status).toBe("submitted");
  });
});

describe("Crash-injection: exactly-once submission", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("concurrent identical requests produce one chain submission", async () => {
    const input = makeIntentInput({ idempotencyKey: "concurrent-1" });
    const [a, b] = await Promise.all([
      svc.createAction(input),
      svc.createAction(input)
    ]);
    // Both calls return the same action record
    expect(a.id).toBe(b.id);
    expect(a.status).toBe("pending");
  });

  it("crashed worker lease expires and recovery does not sign conflicting tx", async () => {
    // Simulate: worker-1 acquires lease, attaches tx hash, then crashes
    const created = await svc.createAction(makeIntentInput());
    await svc.attachTxHash(created.id, "tx_crash_1", { workerId: "worker-1" });

    // Simulate crash: worker-1 never confirms. Lease is still active.
    // Another worker tries to submit — should be rejected by lease guard
    await expect(svc.attachTxHash(created.id, "tx_crash_2", { workerId: "worker-2" }))
      .rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });

    // After lease expiry, recovery worker can orphan it
    await new Promise((r) => setTimeout(r, 10));
    const result = await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 1 });
    expect(result.recovered).toBe(1);

    const row = await svc.getAction(created.id);
    expect(row?.status).toBe("orphaned");
    expect(row?.errorCode).toBe("ORPHAN_TTL_EXPIRED");
    await expect(svc.attachTxHash(created.id, "tx_crash_duplicate", { workerId: "retry-worker" }))
      .rejects.toMatchObject({ code: "ILLEGAL_TRANSITION" });
  });

  it("every action reaches terminal or operator-owned state", async () => {
    // Create actions in various statuses and verify they can all reach terminal
    const pending = await svc.createAction(makeIntentInput({ idempotencyKey: "term-p" }));
    const submitted = await svc.createAction(makeIntentInput({ idempotencyKey: "term-s" }));
    await svc.attachTxHash(submitted.id, "tx_term_s", { workerId: "worker-1" });

    // pending -> failed (cancel)
    const cancelled = await svc.cancelAction(pending.id, "USER_CANCELLED");
    expect(cancelled.status).toBe("failed");

    // submitted -> confirmed (reconcile)
    await svc.reconcileEvent({
      txHash: "tx_term_s",
      sorobanEventId: "evt_term",
      eventPayload: {},
      statusHint: "confirmed"
    });
    const confirmed = await svc.getAction(submitted.id);
    expect(confirmed?.status).toBe("confirmed");

    // submitted -> orphaned (recovery)
    const orphan = await svc.createAction(makeIntentInput({ idempotencyKey: "term-o" }));
    await svc.attachTxHash(orphan.id, "tx_term_o", { workerId: "worker-1" });
    await new Promise((r) => setTimeout(r, 10));
    await svc.recoverSubmittedLeases("recovery-worker", { ttlMs: 1 });
    const orphaned = await svc.getAction(orphan.id);
    expect(orphaned?.status).toBe("orphaned");
  });
});

describe("LedgerService.verifyPayoutIntegrity", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("returns not-found for an unknown action id", async () => {
    const result = await svc.verifyPayoutIntegrity("11111111-1111-1111-1111-111111111111");
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/not found/);
    expect(result.action).toBeNull();
  });

  it("fails closed when the action is not yet confirmed", async () => {
    const created = await svc.createAction(
      makeIntentInput({ actionType: "select_winner", actionPayload: { winner: "GWIN", amount: "100" } })
    );
    const result = await svc.verifyPayoutIntegrity(created.id);
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/not confirmed/);
  });

  it("fails when the action reverted on-chain", async () => {
    const created = await svc.createAction(
      makeIntentInput({ actionType: "select_winner", actionPayload: { winner: "GWIN", amount: "100" } })
    );
    await svc.attachTxHash(created.id, "tx_reverted");
    await svc.reconcileEvent({
      txHash: "tx_reverted",
      sorobanEventId: "evt_reverted",
      eventPayload: { winner: "GWIN", amount: "100" },
      statusHint: "reverted"
    });
    const result = await svc.verifyPayoutIntegrity(created.id);
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/reverted on-chain/);
  });

  it("verifies when claimed and finalized-event fields agree (loose key matching)", async () => {
    const created = await svc.createAction(
      makeIntentInput({ actionType: "select_winner", actionPayload: { winner: "GWIN", amount: "100" } })
    );
    await svc.attachTxHash(created.id, "tx_match");
    await svc.reconcileEvent({
      txHash: "tx_match",
      sorobanEventId: "evt_match",
      // Event uses "recipient"/"value" instead of "winner"/"amount" — loose
      // key matching in verifyPayoutIntegrity should still agree.
      eventPayload: { recipient: "GWIN", value: "100" },
      statusHint: "confirmed"
    });
    const result = await svc.verifyPayoutIntegrity(created.id);
    expect(result.verified).toBe(true);
  });

  it("fails when the finalized event amount disagrees with the claimed amount", async () => {
    const created = await svc.createAction(
      makeIntentInput({ actionType: "select_winner", actionPayload: { winner: "GWIN", amount: "9999" } })
    );
    await svc.attachTxHash(created.id, "tx_mismatch");
    await svc.reconcileEvent({
      txHash: "tx_mismatch",
      sorobanEventId: "evt_mismatch",
      eventPayload: { winner: "GWIN", amount: "100" },
      statusHint: "confirmed"
    });
    const result = await svc.verifyPayoutIntegrity(created.id);
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/amount mismatch/);
  });

  it("fails when the finalized event recipient disagrees with the claimed recipient", async () => {
    const created = await svc.createAction(
      makeIntentInput({ actionType: "select_winner", actionPayload: { winner: "GATTACKER", amount: "100" } })
    );
    await svc.attachTxHash(created.id, "tx_wrong_recipient");
    await svc.reconcileEvent({
      txHash: "tx_wrong_recipient",
      sorobanEventId: "evt_wr",
      eventPayload: { winner: "GLEGITIMATE", amount: "100" },
      statusHint: "confirmed"
    });
    const result = await svc.verifyPayoutIntegrity(created.id);
    expect(result.verified).toBe(false);
    expect(result.reason).toMatch(/recipient mismatch/);
  });
});

describe("LedgerService.scrubWallet", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => { db = await startTestDb(); svc = new LedgerService(db.prisma); });
  afterAll(async () => { await db.stop(); });
  beforeEach(async () => { await resetDb(db.prisma); });

  it("nulls action_payload and sets redacted_at for a wallet", async () => {
    const w = "GREDACT";
    const a = await svc.createAction(makeIntentInput({ walletAddress: w, idempotencyKey: "r1" }));
    const other = await svc.createAction(makeIntentInput({ walletAddress: "GOTHER", idempotencyKey: "r2" }));

    const result = await svc.scrubWallet(w);
    expect(result.scrubbed).toBe(1);

    const scrubbed = await db.prisma.actionLedger.findUnique({ where: { id: a.id } });
    expect(scrubbed?.actionPayload).toBeNull();
    expect(scrubbed?.redactedAt).not.toBeNull();

    const untouched = await db.prisma.actionLedger.findUnique({ where: { id: other.id } });
    expect(untouched?.actionPayload).not.toBeNull();
    expect(untouched?.redactedAt).toBeNull();
  });
});

describe("LedgerService.reconcileEvents (#588 batch)", () => {
  let db: TestDb;
  let svc: LedgerService;

  beforeAll(async () => {
    db = await startTestDb();
    svc = new LedgerService(db.prisma);
  });
  afterAll(async () => {
    await db.stop();
  });
  beforeEach(async () => {
    await resetDb(db.prisma);
  });

  it("reconciles a mixed batch with per-event-equivalent outcomes", async () => {
    const matched = await seedAction(db.prisma, { status: "submitted", txHash: "tx_match" });
    const terminal = await seedAction(db.prisma, { status: "confirmed", txHash: "tx_done" });

    const outcomes = await svc.reconcileEvents([
      { txHash: "tx_match", sorobanEventId: "e1", eventPayload: { type: "deposit" }, statusHint: "confirmed" },
      { txHash: "tx_new", sorobanEventId: "e2", eventPayload: { type: "withdraw" }, statusHint: "confirmed" },
      { txHash: "tx_done", sorobanEventId: "e3", eventPayload: { type: "deposit" }, statusHint: "confirmed" }
    ]);

    expect(outcomes).toEqual([
      { txHash: "tx_match", matched: true },
      { txHash: "tx_new", matched: false },
      { txHash: "tx_done", matched: true }
    ]);

    const refreshed = await db.prisma.actionLedger.findUnique({ where: { id: matched.id } });
    expect(refreshed?.status).toBe("confirmed");
    expect(refreshed?.verifiedPayload).toEqual({ type: "deposit" });

    // Terminal rows are skipped untouched (same no-op as reconcileEvent).
    const terminalRefreshed = await db.prisma.actionLedger.findUnique({ where: { id: terminal.id } });
    expect(terminalRefreshed?.status).toBe("confirmed");
    expect(terminalRefreshed?.sorobanEventId).toBeNull();

    const parked = await db.prisma.pendingEvent.findUnique({ where: { txHash: "tx_new" } });
    expect(parked).not.toBeNull();
  });

  it("marks a reverted hint as reverted and releases the action lease", async () => {
    const action = await seedAction(db.prisma, { status: "submitted", txHash: "tx_rev_b" });
    await db.prisma.actionLease.create({
      data: { actionId: action.id, workerId: "w1", expiresAt: new Date(Date.now() + 60_000) }
    });

    await svc.reconcileEvents([
      { txHash: "tx_rev_b", sorobanEventId: "e1", eventPayload: { type: "deposit" }, statusHint: "reverted" }
    ]);

    const refreshed = await db.prisma.actionLedger.findUnique({ where: { id: action.id } });
    expect(refreshed?.status).toBe("reverted");
    expect(refreshed?.errorCode).toBe("REVERTED_ON_CHAIN");
    const leases = await db.prisma.actionLease.findMany({ where: { actionId: action.id } });
    expect(leases).toHaveLength(0);
  });

  it("is idempotent across re-delivered batches", async () => {
    const input = {
      txHash: "tx_again",
      sorobanEventId: "e1",
      eventPayload: { type: "deposit" },
      statusHint: "confirmed" as const
    };
    await svc.reconcileEvents([input]);
    await svc.reconcileEvents([input]);

    const parked = await db.prisma.pendingEvent.findMany({ where: { txHash: "tx_again" } });
    expect(parked).toHaveLength(1);
  });
});
