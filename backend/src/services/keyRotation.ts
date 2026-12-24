/**
 * Key rotation with overlapping validity (#1277).
 *
 * A shared secret (API key, internal service secret) is rotated in three
 * steps without any window in which legitimate callers are rejected:
 *
 *   1. Deploy the new secret as the *current* key and move the old secret to
 *      *previous* with an explicit `expiresAt` (the overlap window).
 *   2. Callers migrate to the new key at their own pace. Requests that still
 *      present the previous key succeed but are flagged, so operators can see
 *      who has not migrated yet (`X-Key-Rotation: previous-key` header).
 *   3. When the window closes the previous key stops authenticating on its
 *      own; removing it from config afterwards is cosmetic.
 *
 * Rollback: if the new key has to be withdrawn, swap the two values back
 * (old secret current, new secret previous with a short expiry). Both keys
 * remain valid while the swap propagates, so rollback is also gap-free.
 *
 * Security properties:
 * - every configured key is compared on every request, in constant time and
 *   without early exit, so response latency does not reveal which key matched;
 * - an expired or not-yet-valid key is rejected exactly like an unknown key
 *   (callers only ever see 401), and the overlap window is bounded: a
 *   previous key without an expiry is a configuration error;
 * - the current key and the previous key must differ.
 */

import { timingSafeStringEqual } from "../utils/timingSafeCompare.js";

export type RotatingKey = {
  /** Stable, non-secret label for logs and metrics (never the secret). */
  id: string;
  secret: string;
  /** Inclusive start of validity; omitted = valid immediately. */
  notBefore?: Date;
  /** Exclusive end of validity; omitted = no expiry (current key only). */
  expiresAt?: Date;
};

export type KeyRing = {
  readonly current: RotatingKey;
  readonly previous: readonly RotatingKey[];
};

export type KeyMatch =
  | { ok: true; keyId: string; role: "current" | "previous"; expiresAt?: Date }
  | { ok: false; reason: "missing" | "invalid" | "expired" | "not_yet_valid" };

/** Hard cap on an overlap window so a forgotten rotation cannot last forever. */
export const MAX_OVERLAP_MS = 90 * 24 * 60 * 60 * 1000;

export class KeyRotationConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyRotationConfigError";
  }
}

/**
 * Builds and validates a keyring. Throws KeyRotationConfigError on unsafe
 * configuration so a bad rotation fails at boot, not at request time.
 */
export function createKeyRing(
  current: RotatingKey,
  previous: readonly RotatingKey[] = [],
  now: Date = new Date()
): KeyRing {
  if (!current.secret) throw new KeyRotationConfigError(`key ${current.id}: secret is empty`);
  const ids = new Set([current.id]);
  for (const key of previous) {
    if (!key.secret) throw new KeyRotationConfigError(`key ${key.id}: secret is empty`);
    if (ids.has(key.id)) throw new KeyRotationConfigError(`key ${key.id}: duplicate key id`);
    ids.add(key.id);
    if (key.secret === current.secret) {
      throw new KeyRotationConfigError(`key ${key.id}: previous key must differ from the current key`);
    }
    if (!key.expiresAt || Number.isNaN(key.expiresAt.getTime())) {
      throw new KeyRotationConfigError(`key ${key.id}: a previous key requires a valid expiresAt (bounded overlap)`);
    }
    if (key.expiresAt.getTime() - now.getTime() > MAX_OVERLAP_MS) {
      throw new KeyRotationConfigError(`key ${key.id}: overlap window exceeds ${MAX_OVERLAP_MS / 86_400_000} days`);
    }
  }
  return Object.freeze({ current, previous: Object.freeze([...previous]) });
}

/** Wraps a single legacy secret; preserves the pre-rotation contract. */
export function singleKeyRing(secret: string, id = "current"): KeyRing {
  return createKeyRing({ id, secret });
}

const isKeyRing = (value: unknown): value is KeyRing =>
  typeof value === "object" && value !== null && "current" in value && "previous" in value;

/** Accepts the legacy `string` config or a KeyRing. */
export function toKeyRing(config: string | KeyRing): KeyRing {
  return isKeyRing(config) ? config : singleKeyRing(config);
}

function windowState(key: RotatingKey, now: Date): "valid" | "expired" | "not_yet_valid" {
  const t = now.getTime();
  if (key.notBefore && t < key.notBefore.getTime()) return "not_yet_valid";
  if (key.expiresAt && t >= key.expiresAt.getTime()) return "expired";
  return "valid";
}

/**
 * Matches a presented secret against every key in the ring. All keys are
 * compared (no early exit) before the outcome is decided.
 */
export function matchKey(ring: KeyRing, provided: string | undefined, now: Date = new Date()): KeyMatch {
  if (typeof provided !== "string" || provided.length === 0) return { ok: false, reason: "missing" };
  const candidates: Array<{ key: RotatingKey; role: "current" | "previous" }> = [
    { key: ring.current, role: "current" },
    ...ring.previous.map((key) => ({ key, role: "previous" as const })),
  ];
  let hit: { key: RotatingKey; role: "current" | "previous" } | null = null;
  for (const candidate of candidates) {
    // Evaluate every comparison; only remember the first hit.
    const equal = timingSafeStringEqual(provided, candidate.key.secret);
    if (equal && hit === null) hit = candidate;
  }
  if (!hit) return { ok: false, reason: "invalid" };
  const state = windowState(hit.key, now);
  if (state !== "valid") return { ok: false, reason: state };
  return {
    ok: true,
    keyId: hit.key.id,
    role: hit.role,
    ...(hit.key.expiresAt ? { expiresAt: hit.key.expiresAt } : {}),
  };
}

/**
 * Builds a keyring from `<NAME>`, `<NAME>_PREVIOUS` and
 * `<NAME>_PREVIOUS_EXPIRES_AT` style configuration. Returns undefined when no
 * current secret is configured (callers keep their "guard disabled" default).
 */
export function keyRingFromConfig(input: {
  name: string;
  current?: string;
  previous?: string;
  previousExpiresAt?: string;
  now?: Date;
}): KeyRing | undefined {
  if (!input.current) {
    if (input.previous) throw new KeyRotationConfigError(`${input.name}_PREVIOUS is set without ${input.name}`);
    return undefined;
  }
  if (!input.previous) {
    if (input.previousExpiresAt) {
      throw new KeyRotationConfigError(`${input.name}_PREVIOUS_EXPIRES_AT is set without ${input.name}_PREVIOUS`);
    }
    return singleKeyRing(input.current, `${input.name.toLowerCase()}:current`);
  }
  return createKeyRing(
    { id: `${input.name.toLowerCase()}:current`, secret: input.current },
    [{
      id: `${input.name.toLowerCase()}:previous`,
      secret: input.previous,
      expiresAt: input.previousExpiresAt ? new Date(input.previousExpiresAt) : undefined,
    }],
    input.now
  );
}

/** Response header set when a request authenticated with a previous key. */
export const KEY_ROTATION_HEADER = "X-Key-Rotation";
