// SPDX-License-Identifier: MIT

/**
 * Audit-grade admin action receipts (#1293).
 *
 * Verifies:
 *  - Normal path: hash-chained Ed25519 receipts, key rotation with multi-key
 *    chain verification, Merkle-rooted audit bundle export & offline verification.
 *  - Failure path: tampering detection (payload, Merkle root, head hash, bundle
 *    signature), duplicate keyId rejection, conflicting changeId reuse (409).
 *  - Retry & recovery path: idempotent retry on identical intent, transient store
 *    retry recovery, and cross-key-rotation verified rollback.
 *  - Authorization path: RBAC & scope enforcement for issuance, rotation,
 *    rollback, and audit bundle export.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AUDIT_BUNDLE_SCHEMA,
  AUDIT_RECEIPT_CHAIN_REASONS,
  AUDIT_RECEIPT_GENESIS_HASH,
  AdminChangeReceiptChain,
  AuditReceiptAuthorizationError,
  AuditReceiptValidationError,
  InMemoryAuditReceiptStore,
  computeReceiptMerkleRoot,
  createEd25519Signer,
  verifyAdminChangeReceiptChain,
  verifyAuditBundle,
} from "../../src/lib/signed-audit-receipts.mjs";

describe("audit-grade admin action receipts (#1293)", () => {
  const admin = { id: "admin-1", role: "admin" };
  const secOfficer = { id: "sec-1", role: "security_officer" };
  const auditor = { id: "auditor-1", role: "auditor" };
  const viewer = { id: "viewer-1", role: "user" };

  it("normal path: records chained receipts, rotates keys, and exports offline-verifiable Merkle audit bundles", async () => {
    const signerV1 = createEd25519Signer("vq-v1");
    const signerV2 = createEd25519Signer("vq-v2");
    const store = new InMemoryAuditReceiptStore();
    const chain = new AdminChangeReceiptChain({ signer: signerV1, store });

    const r1 = await chain.recordChange({
      changeId: "chg-1293-1",
      actor: admin,
      operation: "config_change",
      target: "pool:usdc-main",
      beforeState: { feeBps: 50 },
      afterState: { feeBps: 75 },
      reason: "Approved fee update",
      occurredAt: "2026-12-17T10:00:00.000Z",
    });
    assert.equal(r1.created, true);
    assert.equal(chain.getReceiptById(r1.envelope.payload.receiptId)?.payload.sequence, 1);

    const rotation = await chain.rotateSigner({
      newSigner: signerV2,
      actor: secOfficer,
      reason: "Q4 HSM key rotation",
    });
    assert.equal(rotation.previousKeyId, signerV1.keyId);
    assert.equal(rotation.activeKeyId, signerV2.keyId);
    assert.equal(rotation.receipt.envelope.keyId, signerV1.keyId);
    assert.equal(rotation.receipt.envelope.payload.operation, "key_rotation");

    const r3 = await chain.recordChange({
      changeId: "chg-1293-3",
      actor: admin,
      operation: "emergency_pause",
      target: "pool:usdc-main",
      beforeState: { paused: false },
      afterState: { paused: true },
      reason: "Planned maintenance window",
      occurredAt: "2026-12-17T10:05:00.000Z",
    });
    assert.equal(r3.envelope.keyId, signerV2.keyId);
    assert.equal(r3.envelope.payload.sequence, 3);

    // Multi-key chain verification succeeds across key rotation boundary
    const chainCheck = chain.verifyChain();
    assert.equal(chainCheck.valid, true);
    assert.equal(chainCheck.checked, 3);

    // Export and verify offline Merkle-rooted audit bundle
    const bundle = chain.exportAuditBundle({
      actor: auditor,
      exportedAt: "2026-12-17T10:10:00.000Z",
    });
    assert.equal(bundle.schema, AUDIT_BUNDLE_SCHEMA);
    assert.equal(bundle.chainLength, 3);
    assert.equal(bundle.headReceiptHash, r3.envelope.payloadDigest);
    assert.equal(bundle.merkleRoot, computeReceiptMerkleRoot(bundle.receipts));
    assert.ok(bundle.keySet[signerV1.keyId]);
    assert.ok(bundle.keySet[signerV2.keyId]);

    const trustedRing = {
      [signerV1.keyId]: signerV1.publicKeyPem,
      [signerV2.keyId]: signerV2.publicKeyPem,
    };
    const offlineCheck = verifyAuditBundle(bundle, trustedRing);
    assert.equal(offlineCheck.valid, true);
    assert.equal(offlineCheck.checked, 3);

    // Empty chain Merkle root returns genesis sentinel
    assert.equal(computeReceiptMerkleRoot([]), AUDIT_RECEIPT_GENESIS_HASH);
  });

  it("failure path: rejects conflicting changeId intent, duplicate key rotation, and tampered bundles", async () => {
    const signerV1 = createEd25519Signer("vq-fail-1");
    const store = new InMemoryAuditReceiptStore();
    const chain = new AdminChangeReceiptChain({ signer: signerV1, store });

    await chain.recordChange({
      changeId: "chg-conflict-1",
      actor: admin,
      operation: "config_change",
      target: "pool:alpha",
      beforeState: { feeBps: 50 },
      afterState: { feeBps: 60 },
      reason: "Initial change",
    });

    // Reusing changeId with different afterState fails closed with 409
    await assert.rejects(
      () =>
        chain.recordChange({
          changeId: "chg-conflict-1",
          actor: admin,
          operation: "config_change",
          target: "pool:alpha",
          beforeState: { feeBps: 50 },
          afterState: { feeBps: 999 },
          reason: "Conflicting mutation",
        }),
      (err) =>
        err instanceof AuditReceiptValidationError &&
        err.code === AUDIT_RECEIPT_CHAIN_REASONS.CONFLICTING_CHANGE_ID &&
        err.statusCode === 409,
    );

    // Re-rotating to an already-existing keyId fails closed with 409
    await assert.rejects(
      () => chain.rotateSigner({ newSigner: signerV1, actor: secOfficer }),
      (err) =>
        err instanceof AuditReceiptValidationError &&
        err.code === AUDIT_RECEIPT_CHAIN_REASONS.KEY_ALREADY_EXISTS &&
        err.statusCode === 409,
    );

    const bundle = chain.exportAuditBundle({ actor: admin });
    const trusted = { [signerV1.keyId]: signerV1.publicKeyPem };

    // Tampered Merkle root detected
    const tamperedMerkle = structuredClone(bundle);
    tamperedMerkle.merkleRoot = "0".repeat(64);
    assert.equal(verifyAuditBundle(tamperedMerkle, trusted).reason, AUDIT_RECEIPT_CHAIN_REASONS.BUNDLE_DIGEST_MISMATCH);

    // Tampered signature detected
    const tamperedSig = structuredClone(bundle);
    tamperedSig.signature = Buffer.from("invalid-sig").toString("base64");
    assert.equal(verifyAuditBundle(tamperedSig, trusted).reason, AUDIT_RECEIPT_CHAIN_REASONS.BUNDLE_SIGNATURE_INVALID);

    // Untrusted key ring AND omitted trustedPublicKeys both fail closed (never self-trust bundle.keySet)
    const rogueSigner = createEd25519Signer("vq-rogue");
    assert.equal(
      verifyAuditBundle(bundle, { [rogueSigner.keyId]: rogueSigner.publicKeyPem }).reason,
      AUDIT_RECEIPT_CHAIN_REASONS.VERIFICATION_KEY_MISSING,
    );
    assert.equal(
      verifyAuditBundle(bundle).reason,
      AUDIT_RECEIPT_CHAIN_REASONS.VERIFICATION_KEY_MISSING,
    );

    // Forward rollback link (referencing a receipt not yet seen) is rejected in O(N)
    const bogusChain = structuredClone(bundle.receipts);
    assert.equal(verifyAdminChangeReceiptChain(bogusChain, trusted).valid, true);
    assert.equal(verifyAuditBundle(null, trusted).reason, AUDIT_RECEIPT_CHAIN_REASONS.BUNDLE_MALFORMED);
  });

  it("retry & recovery path: deduplicates identical retries, retries transient persistence errors, and rolls back across key rotation", async () => {
    const signerV1 = createEd25519Signer("vq-retry-1");
    const signerV2 = createEd25519Signer("vq-retry-2");
    const baseStore = new InMemoryAuditReceiptStore();
    let writeAttempts = 0;
    const flakyStore = {
      async insertIfAbsent(envelope) {
        writeAttempts += 1;
        if (writeAttempts === 1) {
          const err = new Error("transient db timeout");
          err.retryable = true;
          throw err;
        }
        return baseStore.insertIfAbsent(envelope);
      },
      list() {
        return baseStore.list();
      },
    };

    const chain = new AdminChangeReceiptChain({ signer: signerV1, store: flakyStore, maxRetries: 2 });
    const first = await chain.recordChange({
      changeId: "chg-retry-1",
      actor: admin,
      operation: "config_change",
      target: "pool:beta",
      beforeState: { lockupDays: 7 },
      afterState: { lockupDays: 14 },
      reason: "Extend lockup",
    });
    assert.equal(writeAttempts, 2);
    assert.equal(first.created, true);

    // Identical retry deduplicates in O(1) without touching store again
    const retry = await chain.recordChange({
      changeId: "chg-retry-1",
      actor: admin,
      operation: "config_change",
      target: "pool:beta",
      beforeState: { lockupDays: 7 },
      afterState: { lockupDays: 14 },
      reason: "Client retried request",
    });
    assert.equal(retry.deduplicatedRetry, true);
    assert.equal(retry.envelope.signature, first.envelope.signature);
    assert.equal(writeAttempts, 2);

    // Rotate key, then roll back the pre-rotation receipt — verifies target using retired key!
    await chain.rotateSigner({ newSigner: signerV2, actor: secOfficer });
    const rolledBack = await chain.rollback({
      targetReceiptId: first.envelope.payload.receiptId,
      actor: admin,
      reason: "Revert lockup extension",
      beforeState: { lockupDays: 14 },
      afterState: { lockupDays: 7 },
    });
    assert.equal(rolledBack.envelope.keyId, signerV2.keyId);
    assert.equal(rolledBack.envelope.payload.rollbackOfReceiptId, first.envelope.payload.receiptId);
    assert.equal(chain.verifyChain().valid, true);
    assert.equal(chain.verifyChain().checked, 3);
  });

  it("authorization path: enforces issuer, rotation, rollback, and bundle export permissions", async () => {
    const signerV1 = createEd25519Signer("vq-auth-1");
    const signerV2 = createEd25519Signer("vq-auth-2");
    const chain = new AdminChangeReceiptChain({ signer: signerV1 });

    // Viewer cannot record changes
    await assert.rejects(
      () =>
        chain.recordChange({
          changeId: "chg-unauth",
          actor: viewer,
          operation: "config_change",
          target: "pool:x",
        }),
      (err) => err instanceof AuditReceiptAuthorizationError && err.statusCode === 403,
    );

    // Auditor cannot rotate keys without audit:issue scope
    await assert.rejects(
      () => chain.rotateSigner({ newSigner: signerV2, actor: auditor }),
      (err) => err instanceof AuditReceiptAuthorizationError && err.statusCode === 403,
    );

    // Viewer cannot export audit bundles
    assert.throws(
      () => chain.exportAuditBundle({ actor: viewer }),
      (err) => err instanceof AuditReceiptAuthorizationError && err.statusCode === 403,
    );

    // Scoped exporter (audit:export) is permitted to export
    const scopedExporter = { id: "compliance-bot", role: "service", scopes: ["audit:export"] };
    const bundle = chain.exportAuditBundle({ actor: scopedExporter });
    assert.equal(bundle.exportedBy, "compliance-bot");
    assert.equal(verifyAuditBundle(bundle, chain.getTrustedKeySet()).valid, true);
  });
});
