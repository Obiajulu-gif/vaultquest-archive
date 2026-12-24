/**
 * Free-text redaction for logs and exports (#1219).
 *
 * `createRedactionMiddleware` redacts values stored under known keys and
 * values that are exactly a wallet or hash. Identifiers embedded in a longer
 * string (an error message, a note, an export cell) slip through, so this
 * scrubs them inside text with the same labelled, hashed placeholders.
 *
 * Paths:
 *  - normal: wallets (G + 55 base32) and 64-hex hashes in text become
 *    `[REDACTED_WALLET:<id>]` / `[REDACTED_TX:<id>]`; the id is a short sha256
 *    prefix so the same value stays correlatable without being recoverable.
 *  - failure: non-string input is returned unchanged and never throws.
 *  - retry: idempotent; already-redacted placeholders are not touched again.
 *  - authorization: `scrubForViewer` only returns raw text to an owner or
 *    admin; every other viewer gets the scrubbed text.
 *
 * Edge cases and recovery: boundaries use look-arounds, so a wallet inside a
 * longer alphanumeric run is left alone (no false positives on long tokens).
 * Redaction is one-way; keep the original in the access-controlled store.
 */
import crypto from "node:crypto";

const WALLET = /(?<![A-Za-z0-9])G[A-Z2-7]{55}(?![A-Za-z0-9])/g;
const HASH = /(?<![A-Za-z0-9])[0-9a-f]{64}(?![A-Za-z0-9])/g;

function shortHash(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function scrubText(text: string): string {
  return text
    .replace(WALLET, (m) => `[REDACTED_WALLET:${shortHash(m)}]`)
    .replace(HASH, (m) => `[REDACTED_TX:${shortHash(m)}]`);
}

/** Scrubs every string in a JSON-like value (objects, arrays, strings). */
export function scrubDeep<T>(value: T): T {
  if (typeof value === "string") return scrubText(value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, scrubDeep(v)])) as T;
  }
  return value;
}

export function scrubForViewer(text: string, viewer: { role: string; isOwner: boolean }): string {
  return viewer.isOwner || viewer.role === "admin" ? text : scrubText(text);
}
