/**
 * Signed audit receipts for admin changes (#1228).
 *
 * A receipt is a signed statement of "which admin changed what, from which
 * value to which value, and when". It reuses the receipt signer from
 * `receipts.ts` (ed25519 over a Stellar keypair) with its own signing domain, so
 * an admin receipt can never be replayed as a user-activity receipt.
 *
 * Paths covered:
 *  - normal: `issueAdminChangeReceipt` signs a canonical payload.
 *  - retry: the receipt id is `sha256(changeId)`, and the payload is derived
 *    only from the change record (no wall clock, no randomness), so issuing the
 *    same change again returns a byte-identical receipt.
 *  - failure: `verifyAdminChangeReceipt` rejects edited payloads, a signature
 *    from an untrusted key, unsupported versions and malformed input.
 *  - authorization: only actors with an admin-level role can be receipted;
 *    anything else throws before a signature is produced.
 *
 * Edge cases and recovery:
 *  - `before`/`after` values are committed by digest, not copied, so a receipt
 *    never leaks a secret config value. Keep the full values in the audit
 *    record the digest was taken from.
 *  - After a signing-key rotation pass the retired public keys as
 *    `trustedKeyIds` so older receipts still verify.
 *  - Receipts are additive and change no existing contract: nothing here
 *    touches the audit chain or the ledger, so removing the module is a
 *    rollback.
 */

import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { canonicalJson } from "../utils/canonicalJson.js";
import type { ReceiptSigner } from "./receipts.js";

export const ADMIN_RECEIPT_VERSION = 1 as const;
export const ADMIN_RECEIPT_ALGORITHM = "ed25519" as const;
export const ADMIN_RECEIPT_DOMAIN = "vaultquest-admin-receipt:v1\n";

/** Roles allowed to make a receipted admin change. */
export const ADMIN_RECEIPT_ROLES = ["maintainer", "admin", "system"] as const;

export interface AdminChangeRecord {
  /** Stable id of the audit record, e.g. the audit row id. */
  changeId: string;
  /** What was changed, e.g. "feature_flag" or "protocol_parameter". */
  category: string;
  targetId: string;
  actor: { subject: string; role: string };
  before: unknown;
  after: unknown;
  rationale?: string | null;
  correlationId?: string | null;
  occurredAt: Date | string;
}

export interface AdminChangeReceiptPayload {
  version: typeof ADMIN_RECEIPT_VERSION;
  receiptId: string;
  changeId: string;
  category: string;
  targetId: string;
  actor: { subject: string; role: string };
  /** sha256 of the canonical previous / new value. */
  beforeDigest: string;
  afterDigest: string;
  rationaleDigest: string | null;
  correlationId: string | null;
  occurredAt: string;
}

export interface SignedAdminChangeReceipt {
  payload: AdminChangeReceiptPayload;
  algorithm: typeof ADMIN_RECEIPT_ALGORITHM;
  /** Signer's Stellar public key (G...). */
  keyId: string;
  /** Base64 ed25519 signature over ADMIN_RECEIPT_DOMAIN + canonicalJson(payload). */
  signature: string;
}

export type AdminReceiptFailure = "MALFORMED" | "UNSUPPORTED_VERSION" | "UNKNOWN_KEY" | "BAD_SIGNATURE";

export class AdminReceiptAuthorizationError extends Error {
  constructor(role: string) {
    super(`role '${role}' cannot produce admin change receipts`);
    this.name = "AdminReceiptAuthorizationError";
  }
}

const digest = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value ?? null)).digest("hex");

export function adminReceiptIdFor(changeId: string): string {
  return `arcpt_${createHash("sha256").update(changeId).digest("hex").slice(0, 40)}`;
}

export function adminReceiptMessage(payload: AdminChangeReceiptPayload): Buffer {
  return Buffer.from(ADMIN_RECEIPT_DOMAIN + canonicalJson(payload), "utf8");
}

/** Pure: the same record always yields the same payload. */
export function buildAdminChangePayload(record: AdminChangeRecord): AdminChangeReceiptPayload {
  if (!(ADMIN_RECEIPT_ROLES as readonly string[]).includes(record.actor.role)) {
    throw new AdminReceiptAuthorizationError(record.actor.role);
  }
  const occurred = record.occurredAt instanceof Date ? record.occurredAt : new Date(record.occurredAt);
  if (Number.isNaN(occurred.getTime())) throw new Error("admin change occurredAt is not a valid date");

  return {
    version: ADMIN_RECEIPT_VERSION,
    receiptId: adminReceiptIdFor(record.changeId),
    changeId: record.changeId,
    category: record.category,
    targetId: record.targetId,
    actor: { subject: record.actor.subject, role: record.actor.role },
    beforeDigest: digest(record.before),
    afterDigest: digest(record.after),
    rationaleDigest: record.rationale ? digest(record.rationale) : null,
    correlationId: record.correlationId ?? null,
    occurredAt: occurred.toISOString(),
  };
}

export function issueAdminChangeReceipt(record: AdminChangeRecord, signer: ReceiptSigner): SignedAdminChangeReceipt {
  const payload = buildAdminChangePayload(record);
  return {
    payload,
    algorithm: ADMIN_RECEIPT_ALGORITHM,
    keyId: signer.keyId,
    signature: signer.sign(adminReceiptMessage(payload)),
  };
}

/**
 * Stateless check. `trustedKeyIds` is the current public key plus any retired
 * keys still accepted after a rotation.
 */
export function verifyAdminChangeReceipt(
  receipt: unknown,
  trustedKeyIds: readonly string[],
): { valid: boolean; reason?: AdminReceiptFailure } {
  const r = receipt as Partial<SignedAdminChangeReceipt> | null;
  if (
    !r ||
    typeof r !== "object" ||
    !r.payload ||
    typeof r.payload !== "object" ||
    typeof r.signature !== "string" ||
    typeof r.keyId !== "string" ||
    r.algorithm !== ADMIN_RECEIPT_ALGORITHM
  ) {
    return { valid: false, reason: "MALFORMED" };
  }
  if (r.payload.version !== ADMIN_RECEIPT_VERSION) return { valid: false, reason: "UNSUPPORTED_VERSION" };
  if (!trustedKeyIds.includes(r.keyId)) return { valid: false, reason: "UNKNOWN_KEY" };

  try {
    const ok = Keypair.fromPublicKey(r.keyId).verify(adminReceiptMessage(r.payload), Buffer.from(r.signature, "base64"));
    return ok ? { valid: true } : { valid: false, reason: "BAD_SIGNATURE" };
  } catch {
    return { valid: false, reason: "MALFORMED" };
  }
}
