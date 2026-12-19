/**
 * Signed webhook timestamp and replay checks (#1280).
 *
 * Header format (one header, comma-separated):
 *
 *   VaultQuest-Signature: t=<unix seconds>,v1=<hex hmac>[,v1=<hex hmac>...]
 *
 * The HMAC-SHA256 is computed over `${t}.${rawBody}` with the shared secret,
 * so the timestamp is covered by the signature and cannot be moved. Several
 * `v1` entries are allowed so a sender can sign with old and new secrets
 * during rotation; the receiver also accepts any of its configured secrets.
 *
 * Checks, in order:
 *   1. header present and well-formed           -> 400 malformed
 *   2. signature matches a configured secret    -> 401 invalid_signature
 *   3. timestamp inside the tolerance window    -> 401 timestamp_outside_tolerance
 *   4. event id not already accepted            -> 200 duplicate (ack, do nothing)
 *
 * The signature is checked before the timestamp so an unauthenticated caller
 * learns nothing about clock skew. Replay protection keys on the event id from
 * the signed body, so a sender retry with a fresh timestamp/signature is still
 * recognised as the same delivery.
 *
 * lib/webhook-replay.ts (#852) is a local debugging tool with a different
 * signature scheme; it is left unchanged.
 */

import * as crypto from "crypto";

export const SIGNATURE_HEADER = "vaultquest-signature";
export const DEFAULT_TOLERANCE_SECONDS = 300;

export type WebhookVerifyStatus =
  | "accepted"
  | "duplicate"
  | "malformed"
  | "invalid_signature"
  | "timestamp_outside_tolerance"
  | "handler_failed";

export interface WebhookVerifyResult {
  status: WebhookVerifyStatus;
  /** HTTP status to return to the sender. */
  httpStatus: 200 | 400 | 401 | 500;
  eventId: string | null;
  message: string;
}

/** Stores accepted event ids. Implementations must make `reserve` atomic. */
export interface ReplayStore {
  /** Returns true if the id was free and is now reserved, false if already present. */
  reserve(eventId: string, ttlMs: number): Promise<boolean>;
  /** Called when the handler fails, so the sender's retry can be processed. */
  release(eventId: string): Promise<void>;
}

export class InMemoryReplayStore implements ReplayStore {
  private readonly seen = new Map<string, number>();
  constructor(private readonly now: () => number = Date.now) {}

  async reserve(eventId: string, ttlMs: number): Promise<boolean> {
    const t = this.now();
    for (const [id, exp] of this.seen) if (exp <= t) this.seen.delete(id);
    if (this.seen.has(eventId)) return false;
    this.seen.set(eventId, t + ttlMs);
    return true;
  }

  async release(eventId: string): Promise<void> {
    this.seen.delete(eventId);
  }

  get size(): number {
    return this.seen.size;
  }
}

export interface VerifierOptions {
  /** Active secrets, newest first. At least one. */
  secrets: string[];
  toleranceSeconds?: number;
  store?: ReplayStore;
  now?: () => number;
  /** Pulls the event id from the parsed body. Default: `body.id`. */
  eventId?: (body: unknown) => unknown;
}

export function signWebhook(rawBody: string, secret: string, timestampSeconds: number): string {
  const sig = crypto.createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`).digest("hex");
  return `t=${timestampSeconds},v1=${sig}`;
}

export function parseSignatureHeader(header: string | null | undefined): { t: number; v1: string[] } | null {
  if (!header || header.length > 4096) return null;
  let t: number | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) return null;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === "t") {
      if (!/^\d{1,12}$/.test(v) || t !== null) return null;
      t = Number(v);
    } else if (k === "v1") {
      if (!/^[0-9a-f]{64}$/i.test(v)) return null;
      v1.push(v.toLowerCase());
    }
    // Unknown schemes (v0, v2...) are ignored for forward compatibility.
  }
  if (t === null || v1.length === 0) return null;
  return { t, v1 };
}

function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

const result = (
  status: WebhookVerifyStatus,
  httpStatus: WebhookVerifyResult["httpStatus"],
  eventId: string | null,
  message: string,
): WebhookVerifyResult => ({ status, httpStatus, eventId, message });

export class SignedWebhookVerifier {
  private readonly secrets: string[];
  private readonly toleranceSeconds: number;
  private readonly store: ReplayStore;
  private readonly now: () => number;
  private readonly extractId: (body: unknown) => unknown;

  constructor(opts: VerifierOptions) {
    const secrets = (opts.secrets ?? []).filter((s) => typeof s === "string" && s.length > 0);
    if (secrets.length === 0) throw new Error("At least one webhook secret is required");
    if (secrets.some((s) => s.length < 16)) throw new Error("Webhook secrets must be at least 16 characters");
    const tol = opts.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
    if (!Number.isFinite(tol) || tol < 1 || tol > 3600) {
      throw new Error("toleranceSeconds must be between 1 and 3600");
    }
    this.secrets = secrets;
    this.toleranceSeconds = tol;
    this.now = opts.now ?? Date.now;
    this.store = opts.store ?? new InMemoryReplayStore(this.now);
    this.extractId = opts.eventId ?? ((b) => (b as { id?: unknown } | null)?.id);
  }

  /** Signature and timestamp only; does not touch the replay store. */
  verifySignature(rawBody: string, header: string | null | undefined): WebhookVerifyResult {
    const parsed = parseSignatureHeader(header);
    if (!parsed) return result("malformed", 400, null, "Missing or malformed signature header");

    const ok = this.secrets.some((secret) => {
      const expected = crypto.createHmac("sha256", secret).update(`${parsed.t}.${rawBody}`).digest("hex");
      return parsed.v1.some((candidate) => safeEqualHex(candidate, expected));
    });
    if (!ok) return result("invalid_signature", 401, null, "Signature does not match");

    const skew = Math.abs(Math.floor(this.now() / 1000) - parsed.t);
    if (skew > this.toleranceSeconds) {
      return result(
        "timestamp_outside_tolerance",
        401,
        null,
        `Timestamp is ${skew}s from server time (tolerance ${this.toleranceSeconds}s)`,
      );
    }
    return result("accepted", 200, null, "Signature valid");
  }

  /**
   * Verify, de-duplicate, and run `handler` at most once per event id.
   * If the handler throws, the reservation is released and 500 is returned so
   * the sender retries; a later retry with a fresh signature is then processed.
   */
  async handle(
    rawBody: string,
    header: string | null | undefined,
    handler: (body: unknown) => Promise<void> | void,
  ): Promise<WebhookVerifyResult> {
    const sig = this.verifySignature(rawBody, header);
    if (sig.status !== "accepted") return sig;

    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return result("malformed", 400, null, "Body is not valid JSON");
    }
    const rawId = this.extractId(body);
    if (typeof rawId !== "string" || rawId.trim() === "" || rawId.length > 256) {
      return result("malformed", 400, null, "Body has no usable event id");
    }
    const eventId = rawId;

    // Keep ids for twice the tolerance so any replay that could still pass the
    // timestamp check is guaranteed to hit the store.
    const fresh = await this.store.reserve(eventId, this.toleranceSeconds * 2 * 1000);
    if (!fresh) return result("duplicate", 200, eventId, "Event already processed");

    try {
      await handler(body);
    } catch (err) {
      await this.store.release(eventId).catch(() => {});
      return result("handler_failed", 500, eventId, err instanceof Error ? err.message : "Handler failed");
    }
    return result("accepted", 200, eventId, "Event processed");
  }
}
