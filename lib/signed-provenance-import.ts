import { createHash, sign, verify, type KeyObject } from 'node:crypto';

export interface ProvenanceMetadata {
  importBatchId: string;
  sourceSystem: string;
  actor: string;
  transformVersion: string;
  importedAt: string;
  keyId: string;
}

export interface SignedImportedRecord<T = unknown> {
  id: string;
  payload: T;
  provenance: ProvenanceMetadata;
  payloadHash: string;
  signatureHex: string;
}

export type ProvenanceCheckStatus =
  | 'verified'
  | 'missing_provenance'
  | 'unknown_key'
  | 'unauthorized_actor'
  | 'payload_hash_mismatch'
  | 'invalid_signature'
  | 'transient_key_lookup_error';

export interface ProvenanceCheckResult {
  valid: boolean;
  status: ProvenanceCheckStatus;
  retryable: boolean;
  recordId: string;
  reason?: string;
}

/**
 * Deterministic SHA-256 hash of canonicalized JSON payload.
 * Time: O(P log P) for key sorting + O(P) hashing; Space: O(P).
 */
export function hashCanonicalPayload(payload: unknown): string {
  const canonical = JSON.stringify(payload, (_k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.keys(v)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = (v as Record<string, unknown>)[key];
          return acc;
        }, {});
    }
    return v;
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function buildEnvelopeMessage(
  id: string,
  payloadHash: string,
  provenance: ProvenanceMetadata
): Buffer {
  return Buffer.from(
    JSON.stringify({
      id,
      payloadHash,
      importBatchId: provenance.importBatchId,
      sourceSystem: provenance.sourceSystem,
      actor: provenance.actor,
      transformVersion: provenance.transformVersion,
      importedAt: provenance.importedAt,
      keyId: provenance.keyId,
    }),
    'utf8'
  );
}

/**
 * Signs an imported record with an Ed25519 private key.
 */
export function signImportedRecord<T>(
  id: string,
  payload: T,
  provenance: ProvenanceMetadata,
  privateKey: KeyObject
): SignedImportedRecord<T> {
  const payloadHash = hashCanonicalPayload(payload);
  const message = buildEnvelopeMessage(id, payloadHash, provenance);
  const signatureHex = sign(null, message, privateKey).toString('hex');
  return { id, payload, provenance, payloadHash, signatureHex };
}

/**
 * Verifies signed provenance for an imported record.
 * Time Complexity: O(P log P) for canonicalization + O(1) Ed25519 verify.
 * Space Complexity: O(P).
 */
export function verifyImportedRecordProvenance<T>(
  record: Partial<SignedImportedRecord<T>>,
  keyRegistry: ReadonlyMap<string, { publicKey: KeyObject; allowedActors: ReadonlySet<string> }>,
  options?: { simulateKeyLookupTransientError?: boolean }
): ProvenanceCheckResult {
  const recordId = typeof record.id === 'string' ? record.id : 'unknown';

  if (options?.simulateKeyLookupTransientError) {
    return {
      valid: false,
      status: 'transient_key_lookup_error',
      retryable: true,
      recordId,
      reason: 'Key registry temporarily unavailable; safe to retry',
    };
  }

  if (!record.id || !record.provenance || !record.payloadHash || !record.signatureHex) {
    return {
      valid: false,
      status: 'missing_provenance',
      retryable: false,
      recordId,
      reason: 'Missing required provenance fields',
    };
  }

  const keyEntry = keyRegistry.get(record.provenance.keyId);
  if (!keyEntry) {
    return {
      valid: false,
      status: 'unknown_key',
      retryable: false,
      recordId,
      reason: `Unknown keyId: ${record.provenance.keyId}`,
    };
  }

  if (!keyEntry.allowedActors.has(record.provenance.actor)) {
    return {
      valid: false,
      status: 'unauthorized_actor',
      retryable: false,
      recordId,
      reason: `Actor ${record.provenance.actor} is not authorized for keyId ${record.provenance.keyId}`,
    };
  }

  const actualHash = hashCanonicalPayload(record.payload);
  if (actualHash !== record.payloadHash) {
    return {
      valid: false,
      status: 'payload_hash_mismatch',
      retryable: false,
      recordId,
      reason: 'Payload hash does not match signed payloadHash',
    };
  }

  const message = buildEnvelopeMessage(record.id, record.payloadHash, record.provenance);
  const sigBuf = Buffer.from(record.signatureHex, 'hex');
  const isValid = sigBuf.length === 64 && verify(null, message, keyEntry.publicKey, sigBuf);

  if (!isValid) {
    return {
      valid: false,
      status: 'invalid_signature',
      retryable: false,
      recordId,
      reason: 'Ed25519 signature verification failed',
    };
  }

  return {
    valid: true,
    status: 'verified',
    retryable: false,
    recordId,
  };
}
