import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";

export const RECEIPT_VERSION = 1;
export const RECEIPT_ALGORITHM = "ed25519";
export const RECEIPT_DOMAIN = "vaultquest-receipt:v1\n";
export const AUDIT_BUNDLE_SCHEMA = "vaultquest.admin-action-receipt-bundle.v1";
export const AUDIT_BUNDLE_DOMAIN = "vaultquest-audit-bundle:v1\n";

/** Chain sentinel used by the first admin-change receipt in a ledger (#1163). */
export const AUDIT_RECEIPT_GENESIS_HASH = "GENESIS";

export const AUDIT_RECEIPT_CHAIN_REASONS = Object.freeze({
  INVALID_INPUT: "AUDIT_RECEIPT_INVALID_INPUT",
  VERIFICATION_KEY_MISSING: "AUDIT_RECEIPT_VERIFICATION_KEY_MISSING",
  CHAIN_SEQUENCE_GAP: "AUDIT_RECEIPT_CHAIN_SEQUENCE_GAP",
  CHAIN_BROKEN: "AUDIT_RECEIPT_CHAIN_BROKEN",
  ROLLBACK_TARGET_NOT_FOUND: "AUDIT_RECEIPT_ROLLBACK_TARGET_NOT_FOUND",
  ROLLBACK_LINK_INVALID: "AUDIT_RECEIPT_ROLLBACK_LINK_INVALID",
  TARGET_RECEIPT_INVALID: "AUDIT_RECEIPT_TARGET_INVALID",
  CONFLICTING_CHANGE_ID: "AUDIT_RECEIPT_CONFLICTING_CHANGE_ID",
  KEY_ALREADY_EXISTS: "AUDIT_RECEIPT_KEY_ALREADY_EXISTS",
  BUNDLE_MALFORMED: "AUDIT_BUNDLE_MALFORMED",
  BUNDLE_DIGEST_MISMATCH: "AUDIT_BUNDLE_DIGEST_MISMATCH",
  BUNDLE_SIGNATURE_INVALID: "AUDIT_BUNDLE_SIGNATURE_INVALID",
  MERKLE_ROOT_MISMATCH: "AUDIT_BUNDLE_MERKLE_ROOT_MISMATCH",
  HEAD_HASH_MISMATCH: "AUDIT_BUNDLE_HEAD_HASH_MISMATCH",
});

export const PRIVILEGED_AUDIT_OPERATIONS = [
  "role_grant",
  "role_revoke",
  "config_change",
  "repair_execute",
  "key_rotation",
  "emergency_pause",
];

export const RECEIPT_STAGES = [
  "requested",
  "submitted",
  "confirmed",
  "failed",
  "reverted",
  "orphaned",
];

const STATUS_TO_STAGE = {
  pending: "requested",
  requested: "requested",
  submitted: "submitted",
  confirmed: "confirmed",
  failed: "failed",
  reverted: "reverted",
  orphaned: "orphaned",
};

const AUTHORIZED_ISSUER_ROLES = new Set(["admin", "security_officer"]);
const AUTHORIZED_EXPORT_ROLES = new Set(["admin", "security_officer", "auditor"]);

export class AuditReceiptAuthorizationError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuditReceiptAuthorizationError";
    this.code = "AUDIT_RECEIPT_UNAUTHORIZED";
    this.statusCode = 403;
  }
}

export class AuditReceiptValidationError extends Error {
  constructor(message, code = "AUDIT_RECEIPT_INVALID", statusCode = 400) {
    super(message);
    this.name = "AuditReceiptValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Deterministic canonical JSON serialization (sorted object keys).
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = keys
    .filter((k) => value[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  return `{${entries.join(",")}}`;
}

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function toIsoTimestamp(ts) {
  if (!ts) return new Date(0).toISOString();
  if (ts instanceof Date) return ts.toISOString();
  const parsed = new Date(ts);
  if (Number.isNaN(parsed.getTime())) {
    throw new AuditReceiptValidationError(`Invalid timestamp: ${ts}`);
  }
  return parsed.toISOString();
}

/**
 * Generate an Ed25519 keypair + keyId for signing and verifying audit receipts.
 */
export function createEd25519Signer(keyIdPrefix = "vq-audit") {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const keyId = `${keyIdPrefix}-${sha256Hex(publicKeyPem).slice(0, 12)}`;
  return { keyId, publicKeyPem, privateKeyPem };
}

/**
 * Authorize an actor to issue signed audit receipts for privileged actions.
 */
export function authorizeAuditReceiptIssuer(actor) {
  if (!actor || typeof actor.id !== "string" || !actor.id.trim()) {
    throw new AuditReceiptAuthorizationError("Authenticated actor is required to issue audit receipts.");
  }
  const role = typeof actor.role === "string" ? actor.role.toLowerCase() : "";
  const scopes = new Set(Array.isArray(actor.scopes) ? actor.scopes : []);

  if (!AUTHORIZED_ISSUER_ROLES.has(role) && !scopes.has("audit:issue")) {
    throw new AuditReceiptAuthorizationError(
      `Actor ${actor.id} with role '${role || "none"}' is not authorized to issue privileged audit receipts.`,
    );
  }
  return true;
}

/**
 * Derive deterministic receipt payload from an action snapshot (no wall-clock/random).
 */
export function buildAuditReceiptPayload(action) {
  if (!action || typeof action !== "object") {
    throw new AuditReceiptValidationError("Action snapshot is required.");
  }
  if (!action.id || !action.idempotencyKey || !action.actorId) {
    throw new AuditReceiptValidationError("Action requires id, idempotencyKey, and actorId.");
  }
  if (!PRIVILEGED_AUDIT_OPERATIONS.includes(action.operation)) {
    throw new AuditReceiptValidationError(
      `Unsupported privileged operation '${action.operation}'.`,
      "UNSUPPORTED_PRIVILEGED_OPERATION",
    );
  }

  // Optional, additive chain fields (#1163). Existing callers are unchanged;
  // when present they are covered by the signed canonical payload.
  if (
    action.sequence !== undefined &&
    (!Number.isInteger(action.sequence) || action.sequence < 1)
  ) {
    throw new AuditReceiptValidationError(
      "Receipt sequence must be a positive integer.",
      AUDIT_RECEIPT_CHAIN_REASONS.INVALID_INPUT,
    );
  }
  if (
    action.prevReceiptHash !== undefined &&
    (typeof action.prevReceiptHash !== "string" || !action.prevReceiptHash.trim())
  ) {
    throw new AuditReceiptValidationError(
      "prevReceiptHash must be a non-empty string.",
      AUDIT_RECEIPT_CHAIN_REASONS.INVALID_INPUT,
    );
  }
  if (
    action.rollbackOfReceiptId !== undefined &&
    (typeof action.rollbackOfReceiptId !== "string" || !action.rollbackOfReceiptId.trim())
  ) {
    throw new AuditReceiptValidationError(
      "rollbackOfReceiptId must be a non-empty string.",
      AUDIT_RECEIPT_CHAIN_REASONS.INVALID_INPUT,
    );
  }

  const stage = STATUS_TO_STAGE[action.status];
  if (!stage) {
    throw new AuditReceiptValidationError(`Unsupported action status '${action.status}'.`);
  }

  const receiptId = sha256Hex(`${action.id}:${stage}`);
  const requestDigest = sha256Hex(
    canonicalJson({
      actorId: action.actorId,
      operation: action.operation,
      target: action.target ?? null,
      params: action.params ?? {},
      idempotencyKey: action.idempotencyKey,
    }),
  );

  return {
    version: RECEIPT_VERSION,
    receiptId,
    operation: action.operation,
    stage,
    actionId: action.id,
    idempotencyKey: action.idempotencyKey,
    ...(action.sequence !== undefined ? { sequence: action.sequence } : {}),
    ...(action.prevReceiptHash !== undefined ? { prevReceiptHash: action.prevReceiptHash } : {}),
    ...(action.rollbackOfReceiptId !== undefined ? { rollbackOfReceiptId: action.rollbackOfReceiptId } : {}),
    actor: {
      id: action.actorId,
      role: action.actorRole ?? "unknown",
    },
    target: action.target ?? null,
    requestDigest,
    requestedAt: toIsoTimestamp(action.createdAt),
    occurredAt: toIsoTimestamp(action.occurredAt ?? action.updatedAt ?? action.createdAt),
    correlationId: action.correlationId ?? action.id,
    errorCode: action.errorCode ?? null,
  };
}

/**
 * In-memory idempotent receipt store (`insertIfAbsent` by receiptId).
 */
export class InMemoryAuditReceiptStore {
  constructor() {
    this.receipts = new Map();
  }

  async insertIfAbsent(envelope) {
    const existing = this.receipts.get(envelope.payload.receiptId);
    if (existing) {
      return { envelope: structuredClone(existing), created: false };
    }
    const copy = structuredClone(envelope);
    this.receipts.set(envelope.payload.receiptId, copy);
    return { envelope: copy, created: true };
  }

  async getByReceiptId(receiptId) {
    const found = this.receipts.get(receiptId);
    return found ? structuredClone(found) : null;
  }

  /** Ordered snapshot for chain verification (#1163). */
  list() {
    return Array.from(this.receipts.values(), (envelope) => structuredClone(envelope));
  }
}

/**
 * Sign and persist a privileged audit receipt with idempotency and retry handling.
 */
export async function issuePrivilegedAuditReceipt({
  actor,
  action,
  signer,
  store = new InMemoryAuditReceiptStore(),
  maxRetries = 2,
}) {
  authorizeAuditReceiptIssuer(actor);

  if (!signer?.privateKeyPem || !signer?.keyId) {
    throw new AuditReceiptValidationError("Valid Ed25519 signer (keyId, privateKeyPem) is required.");
  }

  const payload = buildAuditReceiptPayload(action);
  const canonicalPayload = canonicalJson(payload);
  const message = Buffer.from(`${RECEIPT_DOMAIN}${canonicalPayload}`, "utf8");
  const signature = sign(null, message, signer.privateKeyPem).toString("base64");

  const envelope = {
    algorithm: RECEIPT_ALGORITHM,
    domain: RECEIPT_DOMAIN,
    keyId: signer.keyId,
    payload,
    payloadDigest: sha256Hex(canonicalPayload),
    signature,
  };

  let attempt = 0;
  while (true) {
    try {
      return await store.insertIfAbsent(envelope);
    } catch (err) {
      if (err?.retryable && attempt < maxRetries) {
        attempt += 1;
        continue;
      }
      const wrapped = new Error(`Failed to persist audit receipt: ${err?.message ?? String(err)}`);
      wrapped.code = "RECEIPT_PERSISTENCE_FAILED";
      wrapped.cause = err;
      throw wrapped;
    }
  }
}

/**
 * Authorize an actor to export audit-grade receipt bundles (#1293).
 * Time: O(S) where S = actor.scopes.length; Space: O(1).
 */
export function authorizeAuditReceiptExporter(actor) {
  if (!actor || typeof actor.id !== "string" || !actor.id.trim()) {
    throw new AuditReceiptAuthorizationError("Authenticated actor is required to export audit receipts.");
  }
  const role = typeof actor.role === "string" ? actor.role.toLowerCase() : "";
  const hasScope = Array.isArray(actor.scopes) && actor.scopes.includes("audit:export");
  if (!AUTHORIZED_EXPORT_ROLES.has(role) && !hasScope) {
    throw new AuditReceiptAuthorizationError(
      `Actor ${actor.id} with role '${role || "none"}' is not authorized to export audit receipt bundles.`,
    );
  }
  return true;
}

/**
 * Resolve a verification public key PEM from either a single PEM string or a
 * key ring (Map<keyId, pem> or plain object Record<keyId, pem>). O(1) lookup.
 */
function resolveVerificationKey(publicKeyOrRing, keyId) {
  if (typeof publicKeyOrRing === "string") {
    return publicKeyOrRing;
  }
  if (publicKeyOrRing instanceof Map) {
    return typeof keyId === "string" ? (publicKeyOrRing.get(keyId) ?? null) : null;
  }
  if (publicKeyOrRing && typeof publicKeyOrRing === "object" && typeof keyId === "string") {
    if (Object.prototype.hasOwnProperty.call(publicKeyOrRing, keyId)) {
      const candidate = publicKeyOrRing[keyId];
      return typeof candidate === "string" ? candidate : null;
    }
  }
  return null;
}

/**
 * Compute a deterministic SHA-256 binary Merkle root over receipt payload digests (#1293).
 * Time: O(N) hash operations; Space: O(N) bounded by leaf count.
 */
export function computeReceiptMerkleRoot(envelopes) {
  if (!Array.isArray(envelopes) || envelopes.length === 0) {
    return AUDIT_RECEIPT_GENESIS_HASH;
  }
  let level = envelopes.map((env) => sha256Hex(`leaf:${env?.payloadDigest ?? ""}`));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = i + 1 < level.length ? level[i + 1] : left;
      next.push(sha256Hex(`node:${left}:${right}`));
    }
    level = next;
  }
  return level[0];
}

/**
 * Verify a signed audit receipt's Ed25519 signature, domain, and receiptId integrity.
 * Accepts either a single PEM string or a key ring (Map / Record keyed by keyId).
 * Time: O(P) where P = canonical payload size; Space: O(P).
 */
export function verifyAuditReceipt(envelope, publicKeyOrRing) {
  if (!envelope || !envelope.payload || !envelope.signature) {
    return { valid: false, reason: "MALFORMED_ENVELOPE" };
  }
  if (envelope.algorithm !== RECEIPT_ALGORITHM || envelope.domain !== RECEIPT_DOMAIN) {
    return { valid: false, reason: "UNSUPPORTED_ALGORITHM_OR_DOMAIN" };
  }

  const publicKeyPem = resolveVerificationKey(publicKeyOrRing, envelope.keyId);
  if (!publicKeyPem) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.VERIFICATION_KEY_MISSING };
  }

  const expectedReceiptId = sha256Hex(`${envelope.payload.actionId}:${envelope.payload.stage}`);
  if (envelope.payload.receiptId !== expectedReceiptId) {
    return { valid: false, reason: "RECEIPT_ID_MISMATCH" };
  }

  const canonicalPayload = canonicalJson(envelope.payload);
  if (envelope.payloadDigest && sha256Hex(canonicalPayload) !== envelope.payloadDigest) {
    return { valid: false, reason: "PAYLOAD_DIGEST_MISMATCH" };
  }

  const message = Buffer.from(`${RECEIPT_DOMAIN}${canonicalPayload}`, "utf8");
  let sigOk = false;
  try {
    sigOk = verify(null, message, publicKeyPem, Buffer.from(envelope.signature, "base64"));
  } catch {
    sigOk = false;
  }

  if (!sigOk) {
    return { valid: false, reason: "INVALID_SIGNATURE" };
  }

  return { valid: true, reason: null, receiptId: expectedReceiptId };
}

/**
 * Verify an ordered admin-change receipt chain (#1163, #1293).
 *
 * Checks contiguous 1-based sequences, `prevReceiptHash` links to the previous
 * receipt's payload digest, each Ed25519 signature (supporting key rotation via
 * key rings), and that rollback receipts point backwards to an earlier receipt.
 *
 * Time: O(N) total (O(1) rollback-target lookup via Set); Space: O(N) for seen receipt IDs.
 */
export function verifyAdminChangeReceiptChain(envelopes, publicKeyOrRing) {
  if (!publicKeyOrRing) {
    return {
      valid: false,
      reason: AUDIT_RECEIPT_CHAIN_REASONS.VERIFICATION_KEY_MISSING,
      checked: 0,
    };
  }
  if (!Array.isArray(envelopes)) {
    return {
      valid: false,
      reason: AUDIT_RECEIPT_CHAIN_REASONS.INVALID_INPUT,
      checked: 0,
    };
  }

  let expectedPrevHash = AUDIT_RECEIPT_GENESIS_HASH;
  const seenReceiptIds = new Set();

  for (let i = 0; i < envelopes.length; i += 1) {
    const envelope = envelopes[i];
    const payload = envelope?.payload;
    if (!payload || !envelope.payloadDigest) {
      return { valid: false, reason: "MALFORMED_ENVELOPE", checked: i };
    }
    if (!Number.isInteger(payload.sequence) || payload.sequence !== i + 1) {
      return {
        valid: false,
        reason: AUDIT_RECEIPT_CHAIN_REASONS.CHAIN_SEQUENCE_GAP,
        checked: i,
      };
    }
    if (payload.prevReceiptHash !== expectedPrevHash) {
      return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.CHAIN_BROKEN, checked: i };
    }

    const single = verifyAuditReceipt(envelope, publicKeyOrRing);
    if (!single.valid) return { valid: false, reason: single.reason, checked: i };

    if (payload.rollbackOfReceiptId && !seenReceiptIds.has(payload.rollbackOfReceiptId)) {
      return {
        valid: false,
        reason: AUDIT_RECEIPT_CHAIN_REASONS.ROLLBACK_LINK_INVALID,
        checked: i,
      };
    }

    seenReceiptIds.add(payload.receiptId);
    expectedPrevHash = envelope.payloadDigest;
  }

  return { valid: true, reason: null, checked: envelopes.length };
}

/**
 * Offline verification of an exported audit-grade receipt bundle (#1293).
 * Verifies schema, bundle digest, Ed25519 signature, Merkle root, head hash,
 * and every receipt & link in the chain.
 *
 * Time: O(N); Space: O(N).
 */
export function verifyAuditBundle(bundle, trustedPublicKeys) {
  if (
    !bundle ||
    typeof bundle !== "object" ||
    bundle.schema !== AUDIT_BUNDLE_SCHEMA ||
    !Array.isArray(bundle.receipts) ||
    typeof bundle.signature !== "string" ||
    typeof bundle.keyId !== "string" ||
    typeof bundle.bundleDigest !== "string"
  ) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.BUNDLE_MALFORMED, checked: 0 };
  }

  // Fail-closed trust anchor: callers MUST supply trustedPublicKeys explicitly.
  // Never fall back to `bundle.keySet`, which is untrusted data inside the bundle.
  if (!trustedPublicKeys) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.VERIFICATION_KEY_MISSING, checked: 0 };
  }
  const keyRing = trustedPublicKeys;
  const bundleKeyPem = resolveVerificationKey(keyRing, bundle.keyId);
  if (!bundleKeyPem) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.VERIFICATION_KEY_MISSING, checked: 0 };
  }

  const unsignedBundle = {
    schema: bundle.schema,
    exportedAt: bundle.exportedAt,
    exportedBy: bundle.exportedBy,
    chainLength: bundle.chainLength,
    headReceiptHash: bundle.headReceiptHash,
    merkleRoot: bundle.merkleRoot,
    keySet: bundle.keySet,
    receipts: bundle.receipts,
  };
  const canonicalBundle = canonicalJson(unsignedBundle);
  if (sha256Hex(canonicalBundle) !== bundle.bundleDigest) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.BUNDLE_DIGEST_MISMATCH, checked: 0 };
  }

  const sigMessage = Buffer.from(`${AUDIT_BUNDLE_DOMAIN}${canonicalBundle}`, "utf8");
  let sigOk = false;
  try {
    sigOk = verify(null, sigMessage, bundleKeyPem, Buffer.from(bundle.signature, "base64"));
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.BUNDLE_SIGNATURE_INVALID, checked: 0 };
  }

  if (bundle.chainLength !== bundle.receipts.length) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.BUNDLE_MALFORMED, checked: 0 };
  }

  const expectedHead =
    bundle.receipts.length > 0
      ? bundle.receipts[bundle.receipts.length - 1].payloadDigest
      : AUDIT_RECEIPT_GENESIS_HASH;
  if (bundle.headReceiptHash !== expectedHead) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.HEAD_HASH_MISMATCH, checked: 0 };
  }

  const expectedMerkle = computeReceiptMerkleRoot(bundle.receipts);
  if (bundle.merkleRoot !== expectedMerkle) {
    return { valid: false, reason: AUDIT_RECEIPT_CHAIN_REASONS.MERKLE_ROOT_MISMATCH, checked: 0 };
  }

  return verifyAdminChangeReceiptChain(bundle.receipts, keyRing);
}

/**
 * Append-only, hash-chained admin-change receipt ledger (#1163).
 *
 * Each receipt links to the previous receipt's payload digest, so an edited,
 * reordered, or removed receipt is detectable even when the store itself is
 * compromised. Retries are idempotent on `changeId`, and rollbacks are signed
 * receipts that reference the verified receipt they invert.
 *
 * The store must implement `insertIfAbsent()` from `issuePrivilegedAuditReceipt`;
 * implementing `list()` enables cross-process chain verification by returning
 * all persisted envelopes in insertion order.
 */
export class AdminChangeReceiptChain {
  constructor({
    signer,
    store = new InMemoryAuditReceiptStore(),
    maxRetries = 2,
    nowFn = () => new Date(),
    trustedPublicKeys = null,
  } = {}) {
    if (!signer?.privateKeyPem || !signer?.keyId) {
      throw new AuditReceiptValidationError("Valid Ed25519 signer (keyId, privateKeyPem) is required.");
    }
    this.signer = signer;
    this.store = store;
    this.maxRetries = maxRetries;
    this.nowFn = nowFn;
    this.entries = typeof store.list === "function" ? store.list() : [];
    // O(1) secondary indices for idempotent lookup, conflict detection, and rollback target resolution (#1293).
    this.byChangeId = new Map();
    this.byReceiptId = new Map();
    this.intentDigestByChangeId = new Map();
    for (const envelope of this.entries) {
      if (envelope?.payload?.idempotencyKey) {
        this.byChangeId.set(envelope.payload.idempotencyKey, envelope);
      }
      if (envelope?.payload?.receiptId) {
        this.byReceiptId.set(envelope.payload.receiptId, envelope);
      }
    }
    // Key ring retains retired public keys across rotations so historical receipts stay verifiable.
    this.trustedKeys = new Map();
    if (trustedPublicKeys instanceof Map) {
      for (const [k, v] of trustedPublicKeys.entries()) this.trustedKeys.set(k, v);
    } else if (trustedPublicKeys && typeof trustedPublicKeys === "object") {
      for (const [k, v] of Object.entries(trustedPublicKeys)) this.trustedKeys.set(k, v);
    }
    if (signer.publicKeyPem) {
      this.trustedKeys.set(signer.keyId, signer.publicKeyPem);
    }
  }

  /** Payload digest of the most recent receipt, or the chain genesis sentinel. O(1). */
  get head() {
    const last = this.entries[this.entries.length - 1];
    return last?.payloadDigest ?? AUDIT_RECEIPT_GENESIS_HASH;
  }

  /** Snapshot of trusted public keys (active + retired) for offline verification. O(K). */
  getTrustedKeySet() {
    return Object.fromEntries(this.trustedKeys.entries());
  }

  listReceipts() {
    return this.entries.map((envelope) => structuredClone(envelope));
  }

  /** O(1) lookup by changeId. */
  getReceiptByChangeId(changeId) {
    const found = this.byChangeId.get(changeId);
    return found ? structuredClone(found) : null;
  }

  /** O(1) lookup by receiptId. */
  getReceiptById(receiptId) {
    const found = this.byReceiptId.get(receiptId);
    return found ? structuredClone(found) : null;
  }

  /**
   * Sign and persist an admin-change receipt.
   *
   * Idempotent retry (#1163, #1293): repeating the same `changeId` with the same
   * mutation intent returns the original receipt in O(1) without advancing the
   * chain. Reusing a `changeId` for a conflicting actor/operation/target/state
   * fails closed with 409 CONFLICTING_CHANGE_ID.
   *
   * Time: O(1) amortized (excluding payload canonicalization); Space: O(1) per receipt.
   */
  async recordChange({
    changeId,
    actor,
    actorRole,
    operation,
    target,
    beforeState = {},
    afterState = {},
    reason = "",
    correlationId,
    occurredAt,
    rollbackOfReceiptId,
  }) {
    authorizeAuditReceiptIssuer(actor);
    if (typeof changeId !== "string" || !changeId.trim()) {
      throw new AuditReceiptValidationError(
        "changeId is required.",
        AUDIT_RECEIPT_CHAIN_REASONS.INVALID_INPUT,
      );
    }

    const intentDigest = sha256Hex(
      canonicalJson({
        actorId: actor.id,
        operation,
        target: target ?? null,
        beforeState,
        afterState,
      }),
    );

    const duplicate = this.byChangeId.get(changeId);
    if (duplicate) {
      const recordedIntent = this.intentDigestByChangeId.get(changeId);
      const structuralMatch =
        duplicate.payload.actor?.id === actor.id &&
        duplicate.payload.operation === operation &&
        (duplicate.payload.target ?? null) === (target ?? null);
      if (!structuralMatch || (recordedIntent && recordedIntent !== intentDigest)) {
        throw new AuditReceiptValidationError(
          `changeId '${changeId}' was already committed with different mutation intent.`,
          AUDIT_RECEIPT_CHAIN_REASONS.CONFLICTING_CHANGE_ID,
          409,
        );
      }
      return { envelope: structuredClone(duplicate), created: false, deduplicatedRetry: true };
    }

    const timestamp = occurredAt ?? this.nowFn().toISOString();
    const action = {
      id: changeId,
      idempotencyKey: changeId,
      actorId: actor.id,
      actorRole: actorRole ?? actor.role,
      operation,
      target: target ?? null,
      // Raw states stay out of the signed payload; only their digest is committed.
      params: { beforeState, afterState, reason },
      status: "confirmed",
      createdAt: timestamp,
      occurredAt: timestamp,
      correlationId: correlationId ?? changeId,
      sequence: this.entries.length + 1,
      prevReceiptHash: this.head,
      ...(rollbackOfReceiptId ? { rollbackOfReceiptId } : {}),
    };

    const result = await issuePrivilegedAuditReceipt({
      actor,
      action,
      signer: this.signer,
      store: this.store,
      maxRetries: this.maxRetries,
    });
    if (result.created) {
      this.entries.push(result.envelope);
      this.byChangeId.set(changeId, result.envelope);
      this.byReceiptId.set(result.envelope.payload.receiptId, result.envelope);
      this.intentDigestByChangeId.set(changeId, intentDigest);
    }
    return { ...result, deduplicatedRetry: !result.created };
  }

  /**
   * Rotate the active Ed25519 signing key while recording an audited `key_rotation`
   * receipt signed by the outgoing key and retaining retired public keys for chain
   * verification (#1293).
   */
  async rotateSigner({ newSigner, actor, reason = "scheduled key rotation", changeId }) {
    authorizeAuditReceiptIssuer(actor);
    if (!newSigner?.keyId || !newSigner?.privateKeyPem || !newSigner?.publicKeyPem) {
      throw new AuditReceiptValidationError(
        "newSigner must include keyId, privateKeyPem, and publicKeyPem.",
        AUDIT_RECEIPT_CHAIN_REASONS.INVALID_INPUT,
      );
    }
    if (this.trustedKeys.has(newSigner.keyId)) {
      throw new AuditReceiptValidationError(
        `Signing key '${newSigner.keyId}' already exists in trusted key ring.`,
        AUDIT_RECEIPT_CHAIN_REASONS.KEY_ALREADY_EXISTS,
        409,
      );
    }

    const previousKeyId = this.signer.keyId;
    const rotationChangeId = changeId ?? `key-rotation:${previousKeyId}->${newSigner.keyId}`;
    const receipt = await this.recordChange({
      changeId: rotationChangeId,
      actor,
      operation: "key_rotation",
      target: `signer:${previousKeyId}`,
      beforeState: { activeKeyId: previousKeyId },
      afterState: { activeKeyId: newSigner.keyId },
      reason,
    });

    this.signer = newSigner;
    this.trustedKeys.set(newSigner.keyId, newSigner.publicKeyPem);
    return { receipt, previousKeyId, activeKeyId: newSigner.keyId };
  }

  /**
   * Export a signed, Merkle-rooted audit evidence bundle verifiable offline (#1293).
   * Time: O(N); Space: O(N).
   */
  exportAuditBundle({ actor, exportedAt } = {}) {
    authorizeAuditReceiptExporter(actor);
    const receipts = typeof this.store.list === "function" ? this.store.list() : this.listReceipts();
    const headReceiptHash =
      receipts.length > 0 ? receipts[receipts.length - 1].payloadDigest : AUDIT_RECEIPT_GENESIS_HASH;
    const merkleRoot = computeReceiptMerkleRoot(receipts);
    const keySet = this.getTrustedKeySet();

    const unsignedBundle = {
      schema: AUDIT_BUNDLE_SCHEMA,
      exportedAt: exportedAt ?? this.nowFn().toISOString(),
      exportedBy: actor.id,
      chainLength: receipts.length,
      headReceiptHash,
      merkleRoot,
      keySet,
      receipts,
    };
    const canonicalBundle = canonicalJson(unsignedBundle);
    const bundleDigest = sha256Hex(canonicalBundle);
    const sigMessage = Buffer.from(`${AUDIT_BUNDLE_DOMAIN}${canonicalBundle}`, "utf8");
    const signature = sign(null, sigMessage, this.signer.privateKeyPem).toString("base64");

    return {
      ...unsignedBundle,
      algorithm: RECEIPT_ALGORITHM,
      domain: AUDIT_BUNDLE_DOMAIN,
      keyId: this.signer.keyId,
      bundleDigest,
      signature,
    };
  }

  /** Verify every receipt and every link in the chain. Accepts PEM or key ring. */
  verifyChain(publicKeyOrRing = this.trustedKeys.size > 0 ? this.trustedKeys : this.signer.publicKeyPem) {
    const envelopes = typeof this.store.list === "function" ? this.store.list() : this.entries;
    return verifyAdminChangeReceiptChain(envelopes, publicKeyOrRing);
  }

  /**
   * Record a verified rollback of an earlier receipt. `beforeState`/`afterState`
   * are supplied by the caller (normally the target's original values) because
   * raw state is intentionally not stored inside a receipt.
   */
  async rollback({ targetReceiptId, actor, actorRole, reason = "", beforeState = {}, afterState = {}, correlationId }) {
    authorizeAuditReceiptIssuer(actor);
    const target = this.byReceiptId.get(targetReceiptId);
    if (!target) {
      throw new AuditReceiptValidationError(
        `Receipt ${targetReceiptId} not found.`,
        AUDIT_RECEIPT_CHAIN_REASONS.ROLLBACK_TARGET_NOT_FOUND,
      );
    }

    const verifierKey = this.trustedKeys.size > 0 ? this.trustedKeys : this.signer.publicKeyPem;
    const check = verifyAuditReceipt(target, verifierKey);
    if (!check.valid) {
      throw new AuditReceiptValidationError(
        `Cannot roll back an unverified receipt: ${check.reason}`,
        AUDIT_RECEIPT_CHAIN_REASONS.TARGET_RECEIPT_INVALID,
      );
    }

    return this.recordChange({
      changeId: `rollback:${targetReceiptId}`,
      actor,
      actorRole: actorRole ?? actor.role,
      operation: target.payload.operation,
      target: target.payload.target,
      beforeState,
      afterState,
      reason,
      correlationId: correlationId ?? target.payload.correlationId,
      rollbackOfReceiptId: targetReceiptId,
    });
  }
}
