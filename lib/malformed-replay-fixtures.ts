import { createHmac, timingSafeEqual } from 'node:crypto';

export type FixtureCategory =
  | 'normal'
  | 'malformed_missing_fields'
  | 'malformed_invalid_type'
  | 'malformed_oversized'
  | 'malformed_bad_sequence'
  | 'replay_reused_nonce'
  | 'replay_stale_timestamp'
  | 'replay_tampered_payload'
  | 'unauthorized_signer'
  | 'retry_transient';

export interface SignedEnvelope {
  id: string;
  sourceAccount: string;
  sequenceNumber: number;
  nonce: string;
  timestampMs: number;
  event: string;
  data: Record<string, unknown>;
  keyId: string;
  signature: string;
}

export interface AttackFixture {
  name: string;
  category: FixtureCategory;
  expectedStatus:
    | 'accepted'
    | 'malformed'
    | 'replay_rejected'
    | 'stale_rejected'
    | 'unauthorized'
    | 'retryable_error';
  payload: unknown;
}

export interface VerificationContext {
  nowMs: number;
  maxSkewMs: number;
  maxPayloadBytes: number;
  authorizedKeys: ReadonlyMap<string, { secret: string; account: string }>;
  /** Bounded replay-protection state: maps sourceAccount -> last accepted sequenceNumber */
  accountSequences: Map<string, number>;
  /** Bounded seen-nonce set */
  seenNonces: Set<string>;
  maxSeenNonces: number;
}

export interface VerificationOutcome {
  ok: boolean;
  status:
    | 'accepted'
    | 'malformed'
    | 'replay_rejected'
    | 'stale_rejected'
    | 'unauthorized'
    | 'retryable_error';
  retryable: boolean;
  reason: string;
}

/**
 * Canonicalizes the signed portion of an envelope.
 * Time: O(K log K) where K is number of top-level keys; Space: O(P) where P is payload size.
 */
export function canonicalizeEnvelope(env: Omit<SignedEnvelope, 'signature'>): string {
  const orderedData = Object.keys(env.data)
    .sort()
    .reduce<Record<string, unknown>>((acc, k) => {
      acc[k] = env.data[k];
      return acc;
    }, {});

  return JSON.stringify({
    id: env.id,
    sourceAccount: env.sourceAccount,
    sequenceNumber: env.sequenceNumber,
    nonce: env.nonce,
    timestampMs: env.timestampMs,
    event: env.event,
    data: orderedData,
    keyId: env.keyId,
  });
}

export function signEnvelope(
  env: Omit<SignedEnvelope, 'signature'>,
  secret: string
): SignedEnvelope {
  const canonical = canonicalizeEnvelope(env);
  const signature = createHmac('sha256', secret).update(canonical).digest('hex');
  return { ...env, signature };
}

/**
 * Verifies an incoming envelope against malformed structure, authorization,
 * timestamp freshness, and Stellar-style monotonic sequence + nonce replay protection.
 *
 * Time Complexity: O(P) for payload size/HMAC; O(1) for sequence & nonce lookup.
 * Space Complexity: O(1) per call; seenNonces bounded by `maxSeenNonces`.
 */
export function verifyEnvelope(
  raw: unknown,
  ctx: VerificationContext
): VerificationOutcome {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, status: 'malformed', retryable: false, reason: 'Payload must be a non-null object' };
  }

  const serializedSize = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  if (serializedSize > ctx.maxPayloadBytes) {
    return { ok: false, status: 'malformed', retryable: false, reason: 'Payload exceeds maxPayloadBytes' };
  }

  const env = raw as Partial<SignedEnvelope>;
  if (
    typeof env.id !== 'string' || !env.id ||
    typeof env.sourceAccount !== 'string' || !env.sourceAccount ||
    typeof env.nonce !== 'string' || !env.nonce ||
    typeof env.event !== 'string' || !env.event ||
    typeof env.keyId !== 'string' || !env.keyId ||
    typeof env.signature !== 'string' || !env.signature ||
    typeof env.timestampMs !== 'number' || !Number.isFinite(env.timestampMs) ||
    typeof env.sequenceNumber !== 'number' || !Number.isInteger(env.sequenceNumber) ||
    typeof env.data !== 'object' || env.data === null || Array.isArray(env.data)
  ) {
    return { ok: false, status: 'malformed', retryable: false, reason: 'Missing or invalid required fields' };
  }

  if (env.sequenceNumber <= 0) {
    return { ok: false, status: 'malformed', retryable: false, reason: 'Sequence number must be positive' };
  }

  // Authorization check
  const keyRecord = ctx.authorizedKeys.get(env.keyId);
  if (!keyRecord || keyRecord.account !== env.sourceAccount) {
    return { ok: false, status: 'unauthorized', retryable: false, reason: 'Unknown keyId or account mismatch' };
  }

  const canonical = canonicalizeEnvelope(env as SignedEnvelope);
  const expectedSig = createHmac('sha256', keyRecord.secret).update(canonical).digest('hex');
  const sigBuf = Buffer.from(env.signature, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return { ok: false, status: 'unauthorized', retryable: false, reason: 'Invalid signature' };
  }

  // Freshness check
  if (Math.abs(ctx.nowMs - env.timestampMs) > ctx.maxSkewMs) {
    return { ok: false, status: 'stale_rejected', retryable: false, reason: 'Timestamp outside replay window' };
  }

  // Replay protection: Stellar-style monotonic sequence number + bounded nonce set
  const lastSeq = ctx.accountSequences.get(env.sourceAccount) ?? 0;
  if (env.sequenceNumber <= lastSeq) {
    return { ok: false, status: 'replay_rejected', retryable: false, reason: 'Sequence number already consumed (tx:bad_seq)' };
  }

  const nonceKey = `${env.sourceAccount}:${env.nonce}`;
  if (ctx.seenNonces.has(nonceKey)) {
    return { ok: false, status: 'replay_rejected', retryable: false, reason: 'Duplicate nonce detected' };
  }

  // Evict oldest nonce if at capacity (FIFO/insertion-order Set in JS)
  if (ctx.seenNonces.size >= ctx.maxSeenNonces) {
    const oldest = ctx.seenNonces.values().next().value;
    if (oldest !== undefined) ctx.seenNonces.delete(oldest);
  }
  ctx.seenNonces.add(nonceKey);
  ctx.accountSequences.set(env.sourceAccount, env.sequenceNumber);

  return { ok: true, status: 'accepted', retryable: false, reason: 'Verified' };
}

/**
 * Generates deterministic malformed payload and replay attack fixtures (#1057).
 */
export function buildAttackFixtures(
  nowMs: number,
  secret: string,
  keyId = 'key-1',
  sourceAccount = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF'
): AttackFixture[] {
  const base: Omit<SignedEnvelope, 'signature'> = {
    id: 'evt-001',
    sourceAccount,
    sequenceNumber: 1,
    nonce: 'nonce-001',
    timestampMs: nowMs,
    event: 'vault.deposit',
    data: { amount: '100', asset: 'XLM' },
    keyId,
  };

  const valid = signEnvelope(base, secret);

  const tampered: SignedEnvelope = {
    ...valid,
    data: { amount: '999999', asset: 'XLM' },
  };

  const stale = signEnvelope({ ...base, id: 'evt-stale', sequenceNumber: 2, nonce: 'nonce-stale', timestampMs: nowMs - 10 * 60 * 1000 }, secret);

  const badSeq = signEnvelope({ ...base, id: 'evt-badseq', sequenceNumber: 0, nonce: 'nonce-badseq' }, secret);

  const unauthorized = signEnvelope({ ...base, id: 'evt-unauth', sequenceNumber: 3, nonce: 'nonce-unauth', keyId: 'unknown-key' }, 'wrong-secret');

  return [
    { name: 'valid_signed_envelope', category: 'normal', expectedStatus: 'accepted', payload: valid },
    { name: 'missing_required_fields', category: 'malformed_missing_fields', expectedStatus: 'malformed', payload: { id: 'evt-x' } },
    { name: 'non_object_payload', category: 'malformed_invalid_type', expectedStatus: 'malformed', payload: ['not', 'an', 'object'] },
    { name: 'oversized_payload', category: 'malformed_oversized', expectedStatus: 'malformed', payload: { ...valid, data: { blob: 'x'.repeat(20_000) } } },
    { name: 'non_positive_sequence', category: 'malformed_bad_sequence', expectedStatus: 'malformed', payload: badSeq },
    { name: 'tampered_payload_after_signing', category: 'replay_tampered_payload', expectedStatus: 'unauthorized', payload: tampered },
    { name: 'stale_timestamp_replay', category: 'replay_stale_timestamp', expectedStatus: 'stale_rejected', payload: stale },
    { name: 'unauthorized_key_id', category: 'unauthorized_signer', expectedStatus: 'unauthorized', payload: unauthorized },
    { name: 'reused_nonce_replay', category: 'replay_reused_nonce', expectedStatus: 'replay_rejected', payload: valid },
  ];
}
