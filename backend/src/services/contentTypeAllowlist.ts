/**
 * Strict content allow-list (#1227), complementing the URL checks in
 * `strictAllowlistService.ts` with a check of the *content type* a response or
 * upload claims, and of what its first bytes say it is.
 *
 * Paths:
 *  - normal: an exact media type from the allow-list (parameters such as
 *    `charset=utf-8` are ignored) is allowed.
 *  - failure: a type that is not listed, a malformed header, or a header with
 *    several types is rejected with a stable `code`.
 *  - retry: pure and deterministic; fetch again and re-validate after the
 *    sender fixes the header.
 *  - authorization: untrusted sources get the strict list only; a trusted
 *    source (`trusted: true`, set by the caller after authenticating the
 *    sender) may also use the policy's `trustedExtra` types.
 *
 * Edge cases and recovery: matching is exact on `type/subtype` after
 * lowercasing (no wildcards, no `+suffix` guessing); a declared type that
 * disagrees with the magic bytes (e.g. `image/png` that starts with `<html`)
 * is rejected as `CONTENT_MISMATCH` so a spoofed header cannot smuggle markup.
 */
export interface ContentPolicy {
  allowed: readonly string[];
  /** Extra types only accepted from trusted senders. */
  trustedExtra?: readonly string[];
}

export type ContentCheck =
  | { allowed: true; mediaType: string }
  | { allowed: false; code: "MALFORMED" | "MULTIPLE_TYPES" | "NOT_ALLOWED" | "CONTENT_MISMATCH"; reason: string };

export const DEFAULT_CONTENT_POLICY: ContentPolicy = {
  allowed: ["application/json", "text/plain", "image/png", "image/jpeg"],
  trustedExtra: ["application/pdf"],
};

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

const MAGIC: Record<string, (b: Uint8Array) => boolean> = {
  "image/png": (b) => b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  "image/jpeg": (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "application/pdf": (b) => b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46,
};

export function validateContentType(
  header: string,
  opts: { trusted?: boolean; policy?: ContentPolicy; head?: Uint8Array } = {},
): ContentCheck {
  const policy = opts.policy ?? DEFAULT_CONTENT_POLICY;
  if (header.includes(",")) return { allowed: false, code: "MULTIPLE_TYPES", reason: "exactly one media type is allowed" };
  const mediaType = header.split(";")[0].trim().toLowerCase();
  if (!MEDIA_TYPE.test(mediaType)) return { allowed: false, code: "MALFORMED", reason: "not a valid media type" };

  const allowed = new Set([...policy.allowed, ...(opts.trusted ? (policy.trustedExtra ?? []) : [])].map((t) => t.toLowerCase()));
  if (!allowed.has(mediaType)) return { allowed: false, code: "NOT_ALLOWED", reason: `${mediaType} is not on the allow-list` };

  const sniff = MAGIC[mediaType];
  if (opts.head && sniff && !sniff(opts.head)) {
    return { allowed: false, code: "CONTENT_MISMATCH", reason: `content does not look like ${mediaType}` };
  }
  return { allowed: true, mediaType };
}
