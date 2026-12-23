import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { StellarReceiptSigner, receiptMessage } from "../src/services/receipts.js";
import {
  AdminReceiptAuthorizationError,
  buildAdminChangePayload,
  issueAdminChangeReceipt,
  verifyAdminChangeReceipt,
  type AdminChangeRecord,
} from "../src/services/adminChangeReceipts.js";

// #1228 — signed audit receipts for admin changes.

function record(overrides: Partial<AdminChangeRecord> = {}): AdminChangeRecord {
  return {
    changeId: "chg-1",
    category: "feature_flag",
    targetId: "draw_proof",
    actor: { subject: "admin-1", role: "admin" },
    before: { enabled: false },
    after: { enabled: true },
    rationale: "enable for launch",
    correlationId: "corr-1",
    occurredAt: new Date("2026-12-01T10:00:00.000Z"),
    ...overrides,
  };
}

describe("admin change receipts (#1228)", () => {
  const signer = StellarReceiptSigner.ephemeral();

  it("signs a receipt that verifies against the signer's public key", () => {
    const receipt = issueAdminChangeReceipt(record(), signer);
    expect(receipt.keyId).toBe(signer.keyId);
    expect(verifyAdminChangeReceipt(receipt, [signer.keyId])).toEqual({ valid: true });
  });

  it("commits to before/after by digest and does not copy the values", () => {
    const { payload } = issueAdminChangeReceipt(record({ before: "old-secret", after: "new-secret" }), signer);
    expect(JSON.stringify(payload)).not.toContain("old-secret");
    expect(JSON.stringify(payload)).not.toContain("new-secret");
    expect(payload.beforeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.beforeDigest).not.toBe(payload.afterDigest);
  });

  it("retry: issuing the same change twice yields an identical receipt", () => {
    const a = issueAdminChangeReceipt(record(), signer);
    const b = issueAdminChangeReceipt(record(), signer);
    expect(b.payload).toEqual(a.payload);
    expect(b.signature).toBe(a.signature);
    expect(a.payload.receiptId).toMatch(/^arcpt_/);
  });

  it("failure: an edited payload no longer verifies", () => {
    const receipt = issueAdminChangeReceipt(record(), signer);
    const tampered = structuredClone(receipt);
    tampered.payload.targetId = "something_else";
    expect(verifyAdminChangeReceipt(tampered, [signer.keyId])).toEqual({ valid: false, reason: "BAD_SIGNATURE" });
  });

  it("failure: a key outside the trusted set is rejected, and a retired key still verifies", () => {
    const receipt = issueAdminChangeReceipt(record(), signer);
    const other = Keypair.random().publicKey();
    expect(verifyAdminChangeReceipt(receipt, [other])).toEqual({ valid: false, reason: "UNKNOWN_KEY" });
    expect(verifyAdminChangeReceipt(receipt, [other, signer.keyId])).toEqual({ valid: true });
  });

  it("failure: malformed and unsupported-version input is rejected", () => {
    expect(verifyAdminChangeReceipt(null, [signer.keyId]).reason).toBe("MALFORMED");
    expect(verifyAdminChangeReceipt({ payload: {} }, [signer.keyId]).reason).toBe("MALFORMED");
    const receipt = issueAdminChangeReceipt(record(), signer);
    const future = { ...receipt, payload: { ...receipt.payload, version: 2 } };
    expect(verifyAdminChangeReceipt(future, [signer.keyId]).reason).toBe("UNSUPPORTED_VERSION");
  });

  it("authorization: a non-admin role cannot be receipted", () => {
    expect(() => buildAdminChangePayload(record({ actor: { subject: "u", role: "user" } }))).toThrow(
      AdminReceiptAuthorizationError,
    );
  });

  it("a signature is bound to the admin domain and does not verify as another message", () => {
    const receipt = issueAdminChangeReceipt(record(), signer);
    const asUserReceipt = receiptMessage(receipt.payload as never);
    expect(
      Keypair.fromPublicKey(signer.keyId).verify(asUserReceipt, Buffer.from(receipt.signature, "base64")),
    ).toBe(false);
  });
});
