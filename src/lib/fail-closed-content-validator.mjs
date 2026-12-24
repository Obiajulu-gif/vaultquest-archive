// SPDX-License-Identifier: MIT

/**
 * Fail-Closed Validation for Untrusted Content (#1294).
 *
 * Enforces default-deny validation at all untrusted input boundaries (vault
 * metadata, user memos, external URLs, Stellar StrKey identifiers, and nested
 * JSON payloads). Unlike sanitizers that strip or neutralize bad input, this
 * module rejects malformed, unsafe, unknown, or unverified content fail-closed.
 *
 * Standards aligned:
 *  - OWASP Input Validation & SSRF Prevention Cheat Sheets
 *  - Unicode UTS #39 / Trojan Source BiDi control character rejection
 *  - Stellar SEP-0023 StrKey Base32 + CRC16-XModem verification (G/C/S)
 *
 * Complexity:
 *  - validateStellarStrKey: O(1) time, O(1) space (fixed 56-char / 35-byte buffer)
 *  - validateUntrustedText: O(L) time, O(1) auxiliary space (single linear scan, no ReDoS)
 *  - validateUntrustedUrl: O(L + H) time, O(1) space (H = allowlist size)
 *  - validateUntrustedPayload: O(min(N, maxNodes)) time, O(min(D, maxDepth)) space (iterative stack)
 */

import { createHash } from "node:crypto";

export const CONTENT_VALIDATION_CODES = Object.freeze({
  UNKNOWN_PROFILE: "CONTENT_UNKNOWN_PROFILE",
  INVALID_TYPE: "CONTENT_INVALID_TYPE",
  PAYLOAD_TOO_LARGE: "CONTENT_PAYLOAD_TOO_LARGE",
  MAX_DEPTH_EXCEEDED: "CONTENT_MAX_DEPTH_EXCEEDED",
  MAX_NODES_EXCEEDED: "CONTENT_MAX_NODES_EXCEEDED",
  MAX_ARRAY_LENGTH_EXCEEDED: "CONTENT_MAX_ARRAY_LENGTH_EXCEEDED",
  CIRCULAR_REFERENCE: "CONTENT_CIRCULAR_REFERENCE",
  PROTOTYPE_POLLUTION_KEY: "CONTENT_PROTOTYPE_POLLUTION_KEY",
  UNKNOWN_FIELD: "CONTENT_UNKNOWN_FIELD",
  MISSING_REQUIRED_FIELD: "CONTENT_MISSING_REQUIRED_FIELD",
  CONTROL_CHAR_FORBIDDEN: "CONTENT_CONTROL_CHAR_FORBIDDEN",
  BIDI_OR_INVISIBLE_CHAR: "CONTENT_BIDI_OR_INVISIBLE_CHAR",
  MARKUP_FORBIDDEN: "CONTENT_MARKUP_FORBIDDEN",
  SPREADSHEET_FORMULA_FORBIDDEN: "CONTENT_SPREADSHEET_FORMULA_FORBIDDEN",
  SECRET_SEED_DETECTED: "CONTENT_SECRET_SEED_DETECTED",
  STRING_TOO_LONG: "CONTENT_STRING_TOO_LONG",
  STRING_EMPTY: "CONTENT_STRING_EMPTY",
  UNSAFE_URL: "CONTENT_UNSAFE_URL",
  INVALID_STELLAR_STRKEY: "CONTENT_INVALID_STELLAR_STRKEY",
  INVALID_AMOUNT: "CONTENT_INVALID_AMOUNT",
  VERIFIER_UNAVAILABLE: "CONTENT_VERIFIER_UNAVAILABLE",
  INTERNAL_VALIDATION_ERROR: "CONTENT_INTERNAL_VALIDATION_ERROR",
  UNAUTHORIZED: "CONTENT_VALIDATION_UNAUTHORIZED",
  ROLLBACK_UNAVAILABLE: "CONTENT_POLICY_ROLLBACK_UNAVAILABLE",
});

export class ContentValidationAuthorizationError extends Error {
  constructor(message) {
    super(message);
    this.name = "ContentValidationAuthorizationError";
    this.code = CONTENT_VALIDATION_CODES.UNAUTHORIZED;
    this.statusCode = 403;
  }
}

export class ContentPolicyError extends Error {
  constructor(message, code = CONTENT_VALIDATION_CODES.INVALID_TYPE, statusCode = 400) {
    super(message);
    this.name = "ContentPolicyError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const POLICY_WRITE_ROLES = new Set(["admin", "security_officer"]);
const QUARANTINE_READ_ROLES = new Set(["admin", "security_officer", "auditor"]);
const POLLUTION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// ─── Stellar SEP-0023 StrKey Verification (O(1) time, O(1) space) ────────────

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i += 1) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

/** SEP-0023 version bytes: top 5 bits type, low 3 bits algorithm. */
export const STELLAR_STRKEY_VERSION_BYTES = Object.freeze({
  account: 6 << 3, // 48 (0x30) -> 'G'
  contract: 2 << 3, // 16 (0x10) -> 'C'
  secret: 18 << 3, // 144 (0x90) -> 'S'
});

/**
 * CRC16-XModem (poly 0x1021, init 0x0000) per SEP-0023.
 * Time: O(B) where B = 33 bytes -> O(1); Space: O(1).
 */
export function crc16XModem(bytes) {
  let crc = 0x0000;
  for (let i = 0; i < bytes.length; i += 1) {
    crc ^= bytes[i] << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

function decodeBase32Fixed56(str) {
  if (typeof str !== "string" || str.length !== 56) return null;
  const out = new Uint8Array(35);
  let bits = 0;
  let value = 0;
  let outIdx = 0;
  for (let i = 0; i < 56; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 128) return null;
    const digit = BASE32_LOOKUP[code];
    if (digit < 0) return null;
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[outIdx] = (value >>> bits) & 0xff;
      outIdx += 1;
    }
  }
  return outIdx === 35 ? out : null;
}

/**
 * Encode a 32-byte payload into a SEP-0023 StrKey (useful for test fixtures & verification).
 * Time: O(1); Space: O(1).
 */
export function encodeStellarStrKey(type, payload32) {
  const versionByte = STELLAR_STRKEY_VERSION_BYTES[type];
  if (versionByte === undefined || !(payload32 instanceof Uint8Array) || payload32.length !== 32) {
    throw new ContentPolicyError("Invalid StrKey type or 32-byte payload.");
  }
  const raw = new Uint8Array(35);
  raw[0] = versionByte;
  raw.set(payload32, 1);
  const crc = crc16XModem(raw.subarray(0, 33));
  raw[33] = crc & 0xff; // little-endian low byte
  raw[34] = (crc >>> 8) & 0xff; // little-endian high byte

  let out = "";
  let bits = 0;
  let value = 0;
  for (let i = 0; i < raw.length; i += 1) {
    value = (value << 8) | raw[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f];
    }
  }
  return out;
}

/**
 * Verify a Stellar StrKey against SEP-0023 (Base32, version byte, CRC16-XModem LE).
 * Rejects secret seeds ('S...') when expecting 'account' or 'contract'.
 * Time: O(1); Space: O(1).
 */
export function validateStellarStrKey(input, allowedTypes = ["account", "contract"]) {
  if (typeof input !== "string") {
    return { valid: false, code: CONTENT_VALIDATION_CODES.INVALID_STELLAR_STRKEY, reason: "must be a string" };
  }
  const bytes = decodeBase32Fixed56(input);
  if (!bytes) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.INVALID_STELLAR_STRKEY, reason: "invalid StrKey length or Base32" };
  }
  const expectedCrc = crc16XModem(bytes.subarray(0, 33));
  const actualCrc = bytes[33] | (bytes[34] << 8);
  if (expectedCrc !== actualCrc) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.INVALID_STELLAR_STRKEY, reason: "StrKey CRC16-XModem checksum mismatch" };
  }

  const versionByte = bytes[0];
  if (versionByte === STELLAR_STRKEY_VERSION_BYTES.secret && !allowedTypes.includes("secret")) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.SECRET_SEED_DETECTED, reason: "Stellar secret seed (S...) is forbidden in untrusted input" };
  }

  for (const type of allowedTypes) {
    if (STELLAR_STRKEY_VERSION_BYTES[type] === versionByte) {
      return { valid: true, type, value: input };
    }
  }
  return {
    valid: false,
    code: CONTENT_VALIDATION_CODES.INVALID_STELLAR_STRKEY,
    reason: `StrKey version byte 0x${versionByte.toString(16)} is not permitted`,
  };
}

// ─── Linear-Time Text Validator (O(L) time, O(1) space) ──────────────────────

function isBidiOrInvisibleCodePoint(cp) {
  return (
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xe0000 && cp <= 0xe007f) // Unicode Tag block (invisible smuggling)
  );
}

function isForbiddenControlCodePoint(cp, allowMultiline) {
  if (cp === 0x0a || cp === 0x09) return !allowMultiline;
  return cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f);
}

const MARKUP_OR_SCRIPT_PATTERNS = [
  /<\/?[a-zA-Z!?]/,
  /<!--/,
  /\b(?:javascript|vbscript|data)\s*:/i,
  /\bon(?:abort|afterprint|beforeprint|beforeunload|blur|canplay|change|click|contextmenu|copy|cut|dblclick|drag|drop|ended|error|focus|hashchange|input|invalid|keydown|keypress|keyup|load|message|mousedown|mouseenter|mouseleave|mousemove|mouseout|mouseover|mouseup|paste|pause|play|pointerdown|popstate|reset|resize|scroll|search|select|storage|submit|toggle|touchstart|unload|wheel)\s*=/i,
];

const STELLAR_SECRET_CANDIDATE_RE = /\bS[A-Z2-7]{55}\b/g;

/**
 * Fail-closed untrusted text validator.
 * Time: O(L) single linear scan; Space: O(1) auxiliary.
 */
export function validateUntrustedText(
  input,
  {
    maxLength = 512,
    maxBytes = maxLength * 4,
    allowEmpty = false,
    allowMultiline = false,
    forbidSpreadsheetFormula = false,
  } = {},
) {
  if (typeof input !== "string") {
    return { valid: false, code: CONTENT_VALIDATION_CODES.INVALID_TYPE, reason: "expected string" };
  }
  if (input.length > maxLength) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.STRING_TOO_LONG, reason: `exceeds maxLength ${maxLength}` };
  }
  const byteLen = Buffer.byteLength(input, "utf8");
  if (byteLen > maxBytes) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.PAYLOAD_TOO_LARGE, reason: `exceeds maxBytes ${maxBytes}` };
  }

  for (let i = 0; i < input.length; ) {
    const cp = input.codePointAt(i);
    // Reject lone UTF-16 surrogates (invalid Unicode scalar values)
    if (cp >= 0xd800 && cp <= 0xdfff) {
      return {
        valid: false,
        code: CONTENT_VALIDATION_CODES.CONTROL_CHAR_FORBIDDEN,
        reason: `forbidden lone surrogate U+${cp.toString(16).toUpperCase()} at index ${i}`,
      };
    }
    if (isBidiOrInvisibleCodePoint(cp)) {
      return {
        valid: false,
        code: CONTENT_VALIDATION_CODES.BIDI_OR_INVISIBLE_CHAR,
        reason: `forbidden BiDi/invisible character U+${cp.toString(16).toUpperCase().padStart(4, "0")} at index ${i}`,
      };
    }
    if (isForbiddenControlCodePoint(cp, allowMultiline)) {
      return {
        valid: false,
        code: CONTENT_VALIDATION_CODES.CONTROL_CHAR_FORBIDDEN,
        reason: `forbidden control character U+${cp.toString(16).toUpperCase().padStart(4, "0")} at index ${i}`,
      };
    }
    i += cp > 0xffff ? 2 : 1;
  }

  const normalized = input.normalize("NFC").trim();
  if (!allowEmpty && normalized.length === 0) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.STRING_EMPTY, reason: "must not be empty" };
  }

  for (const pattern of MARKUP_OR_SCRIPT_PATTERNS) {
    if (pattern.test(normalized)) {
      return {
        valid: false,
        code: CONTENT_VALIDATION_CODES.MARKUP_FORBIDDEN,
        reason: "embedded HTML, script, or executable URI scheme is forbidden",
      };
    }
  }

  // Detect leaked SEP-0023 secret seeds anywhere in untrusted text.
  STELLAR_SECRET_CANDIDATE_RE.lastIndex = 0;
  let match;
  while ((match = STELLAR_SECRET_CANDIDATE_RE.exec(normalized)) !== null) {
    if (validateStellarStrKey(match[0], ["secret"]).valid) {
      return {
        valid: false,
        code: CONTENT_VALIDATION_CODES.SECRET_SEED_DETECTED,
        reason: "Stellar secret seed detected in untrusted text",
      };
    }
  }

  if (forbidSpreadsheetFormula && /^[=+\-@\t\r]/.test(normalized)) {
    return {
      valid: false,
      code: CONTENT_VALIDATION_CODES.SPREADSHEET_FORMULA_FORBIDDEN,
      reason: "spreadsheet formula prefix is forbidden",
    };
  }

  return { valid: true, value: normalized };
}

// ─── Anti-SSRF Fail-Closed URL Validator (O(L + H) time, O(1) space) ─────────

const MAX_URL_LEN = 2048;
const IPV4_DOTTED_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const NUMERIC_OR_HEX_HOST_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i;
const OCTAL_OR_HEX_IPV4_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)(?:\.(?:0x[0-9a-f]+|0[0-7]+|\d+)){1,3}$/i;

function isForbiddenHostLiteral(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  if (host.includes(":")) return true; // IPv6 or IPv4-mapped IPv6 literal
  if (IPV4_DOTTED_RE.test(host) || NUMERIC_OR_HEX_HOST_RE.test(host) || OCTAL_OR_HEX_IPV4_RE.test(host)) {
    return true;
  }
  return false;
}

function matchesHostAllowlist(hostname, allowedHosts) {
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) return false; // default-deny
  const host = hostname.toLowerCase().replace(/\.$/, "");
  for (let i = 0; i < allowedHosts.length; i += 1) {
    const entry = String(allowedHosts[i] ?? "").trim().toLowerCase();
    if (!entry) continue;
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1); // ".example.com"
      if (host !== entry.slice(2) && host.endsWith(suffix)) return true;
    } else if (host === entry) {
      return true;
    }
  }
  return false;
}

/**
 * Fail-closed URL validator for external links and webhook destinations.
 * Default-deny: requires HTTPS, port 443, non-IP public hostname, and explicit
 * `allowedHosts` membership (empty allowlist denies everything).
 *
 * Time: O(L + H); Space: O(1).
 */
export function validateUntrustedUrl(
  input,
  {
    allowedHosts = [],
    allowedSchemes = ["https:"],
    allowedPorts = [443],
    maxLength = MAX_URL_LEN,
  } = {},
) {
  if (typeof input !== "string") {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: "URL must be a string" };
  }
  const raw = input.trim();
  if (raw.length === 0 || raw.length > maxLength) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: "URL is empty or exceeds max length" };
  }
  for (let i = 0; i < raw.length; i += 1) {
    const cp = raw.charCodeAt(i);
    if (cp <= 0x20 || cp === 0x5c || (cp >= 0x7f && cp <= 0x9f) || isBidiOrInvisibleCodePoint(cp)) {
      return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: "URL contains whitespace, backslash, control, or BiDi character" };
    }
  }
  if (raw.startsWith("//")) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: "protocol-relative URLs are forbidden" };
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: "malformed URL" };
  }

  if (!allowedSchemes.includes(parsed.protocol)) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: `scheme '${parsed.protocol}' is not allowed` };
  }
  if (parsed.username || parsed.password) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: "embedded credentials in URL are forbidden" };
  }
  if (isForbiddenHostLiteral(parsed.hostname)) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: "IP literals and local/internal hosts are forbidden (SSRF protection)" };
  }

  const effectivePort = parsed.port
    ? Number(parsed.port)
    : parsed.protocol === "https:"
      ? 443
      : parsed.protocol === "http:"
        ? 80
        : -1;
  if (!Number.isInteger(effectivePort) || !allowedPorts.includes(effectivePort)) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: `port ${effectivePort} is not allowlisted` };
  }

  if (!matchesHostAllowlist(parsed.hostname, allowedHosts)) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.UNSAFE_URL, reason: `host '${parsed.hostname}' is not in allowlist` };
  }

  return { valid: true, value: parsed.href, hostname: parsed.hostname.toLowerCase() };
}

// ─── Iterative Bounded Structural Guard (O(min(N, maxNodes)) time, O(min(D, maxDepth)) space) ─

/**
 * Inspects any untrusted JSON-like structure using an iterative stack (immune
 * to stack overflow). Rejects prototype-pollution keys, circular references,
 * non-JSON values (functions/symbols/bigints), and size/depth/node bombs.
 */
export function inspectPayloadStructure(
  payload,
  { maxDepth = 8, maxNodes = 500, maxArrayLength = 100, maxBytes = 32_768 } = {},
) {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: false, code: CONTENT_VALIDATION_CODES.INVALID_TYPE, reason: "root payload must be a plain object" };
  }

  const stack = [{ node: payload, depth: 0, path: "$", exit: false }];
  const ancestors = new Set(); // Active ancestor path: catches true cycles without rejecting harmless DAGs.
  let nodes = 0;
  let estimatedBytes = 0;

  while (stack.length > 0) {
    const frame = stack.pop();
    if (frame.exit) {
      ancestors.delete(frame.node);
      continue;
    }
    const { node, depth, path } = frame;
    nodes += 1;
    if (nodes > maxNodes) {
      return { valid: false, code: CONTENT_VALIDATION_CODES.MAX_NODES_EXCEEDED, reason: `exceeded maxNodes (${maxNodes})`, path };
    }
    if (depth > maxDepth) {
      return { valid: false, code: CONTENT_VALIDATION_CODES.MAX_DEPTH_EXCEEDED, reason: `exceeded maxDepth (${maxDepth})`, path };
    }

    if (node === null) {
      estimatedBytes += 4;
      continue;
    }

    const t = typeof node;
    if (t === "string") {
      estimatedBytes += Buffer.byteLength(node, "utf8");
      if (estimatedBytes > maxBytes) {
        return { valid: false, code: CONTENT_VALIDATION_CODES.PAYLOAD_TOO_LARGE, reason: `exceeded maxBytes (${maxBytes})`, path };
      }
      continue;
    }
    if (t === "number") {
      if (!Number.isFinite(node)) {
        return { valid: false, code: CONTENT_VALIDATION_CODES.INVALID_TYPE, reason: "non-finite number is forbidden", path };
      }
      estimatedBytes += 8;
      continue;
    }
    if (t === "boolean") {
      estimatedBytes += 5;
      continue;
    }
    if (t !== "object") {
      return { valid: false, code: CONTENT_VALIDATION_CODES.INVALID_TYPE, reason: `unsupported type '${t}'`, path };
    }

    if (ancestors.has(node)) {
      return { valid: false, code: CONTENT_VALIDATION_CODES.CIRCULAR_REFERENCE, reason: "circular reference detected", path };
    }
    ancestors.add(node);
    stack.push({ node, depth, path, exit: true });

    if (Array.isArray(node)) {
      if (node.length > maxArrayLength) {
        return { valid: false, code: CONTENT_VALIDATION_CODES.MAX_ARRAY_LENGTH_EXCEEDED, reason: `array length ${node.length} exceeds ${maxArrayLength}`, path };
      }
      for (let i = node.length - 1; i >= 0; i -= 1) {
        stack.push({ node: node[i], depth: depth + 1, path: `${path}[${i}]`, exit: false });
      }
      continue;
    }

    // Check ALL own property names (including non-enumerable) to catch __proto__ tricks.
    const ownNames = Object.getOwnPropertyNames(node);
    for (let i = 0; i < ownNames.length; i += 1) {
      const key = ownNames[i];
      if (POLLUTION_KEYS.has(key)) {
        return {
          valid: false,
          code: CONTENT_VALIDATION_CODES.PROTOTYPE_POLLUTION_KEY,
          reason: `forbidden prototype-pollution key '${key}'`,
          path: `${path}.${key}`,
        };
      }
      estimatedBytes += Buffer.byteLength(key, "utf8");
      if (estimatedBytes > maxBytes) {
        return { valid: false, code: CONTENT_VALIDATION_CODES.PAYLOAD_TOO_LARGE, reason: `exceeded maxBytes (${maxBytes})`, path };
      }
      stack.push({ node: node[key], depth: depth + 1, path: `${path}.${key}`, exit: false });
    }
  }

  return { valid: true, nodes, estimatedBytes };
}

// ─── Strict Default-Deny Content Profiles ────────────────────────────────────

export const DEFAULT_CONTENT_PROFILES = Object.freeze({
  vault_metadata: {
    version: 1,
    fields: {
      name: { kind: "text", required: true, maxLength: 100, forbidSpreadsheetFormula: true },
      description: { kind: "text", required: false, maxLength: 500, allowMultiline: true },
      contractId: { kind: "strkey", required: true, allowedTypes: ["contract"] },
      adminWallet: { kind: "strkey", required: true, allowedTypes: ["account"] },
      docsUrl: { kind: "url", required: false },
    },
  },
  import_row: {
    version: 1,
    fields: {
      vaultId: { kind: "text", required: true, maxLength: 128, forbidSpreadsheetFormula: true },
      label: { kind: "text", required: true, maxLength: 128, forbidSpreadsheetFormula: true },
      walletAddress: { kind: "strkey", required: true, allowedTypes: ["account"] },
      amount: { kind: "decimal", required: true, maxLength: 40 },
      destinationUrl: { kind: "url", required: true },
      memo: { kind: "text", required: false, maxLength: 512, allowMultiline: true, forbidSpreadsheetFormula: true },
    },
  },
});

const DECIMAL_RE = /^\d+(?:\.\d{1,7})?$/; // Stellar supports up to 7 decimal places (stroops = 10^-7)

// ─── Stateful Fail-Closed Content Validator with Retry, Quarantine & Rollback ─

function authorize(actor, allowedRoles, requiredScope) {
  if (!actor || typeof actor.id !== "string" || !actor.id.trim()) {
    throw new ContentValidationAuthorizationError("Authenticated actor is required.");
  }
  const role = typeof actor.role === "string" ? actor.role.toLowerCase() : "";
  const hasScope = Array.isArray(actor.scopes) && actor.scopes.includes(requiredScope);
  if (!allowedRoles.has(role) && !hasScope) {
    throw new ContentValidationAuthorizationError(
      `Actor '${actor.id}' with role '${role || "none"}' lacks permission (${requiredScope}).`,
    );
  }
}

export class FailClosedContentValidator {
  constructor({
    allowedHosts = [],
    allowedSchemes = ["https:"],
    allowedPorts = [443],
    profiles = DEFAULT_CONTENT_PROFILES,
    limits = {},
    externalVerifier = null,
    maxRetries = 2,
    retryDelayMs = 10,
    maxQuarantineEntries = 500,
    nowFn = () => new Date(),
  } = {}) {
    this.policyVersion = 1;
    this.policy = {
      allowedHosts: [...allowedHosts],
      allowedSchemes: [...allowedSchemes],
      allowedPorts: [...allowedPorts],
      profiles: structuredClone(profiles),
      limits: {
        maxDepth: limits.maxDepth ?? 8,
        maxNodes: limits.maxNodes ?? 500,
        maxArrayLength: limits.maxArrayLength ?? 100,
        maxBytes: limits.maxBytes ?? 32_768,
      },
    };
    this.policyHistory = [];
    this.externalVerifier = externalVerifier;
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
    this.maxQuarantineEntries = maxQuarantineEntries;
    this.nowFn = nowFn;
    this.quarantine = [];
  }

  /**
   * Validate an untrusted payload against a registered profile.
   * Always fails closed on unknown profile, invalid field, structural bomb,
   * external verifier outage after retries, or unexpected exception.
   */
  async validate(profileName, payload, { correlationId = null } = {}) {
    const violations = [];
    try {
      const profile =
        typeof profileName === "string" && Object.prototype.hasOwnProperty.call(this.policy.profiles, profileName)
          ? this.policy.profiles[profileName]
          : null;
      if (!profile) {
        return this.#reject(profileName, correlationId, [
          { field: "$", code: CONTENT_VALIDATION_CODES.UNKNOWN_PROFILE, message: `unknown content profile '${profileName}'` },
        ]);
      }

      const structure = inspectPayloadStructure(payload, this.policy.limits);
      if (!structure.valid) {
        return this.#reject(profileName, correlationId, [
          { field: structure.path ?? "$", code: structure.code, message: structure.reason },
        ]);
      }

      const fieldSpecs = profile.fields;
      const ownKeys = Object.keys(payload);
      // Fail-closed on unknown fields (default-deny).
      for (let i = 0; i < ownKeys.length; i += 1) {
        const key = ownKeys[i];
        if (!Object.prototype.hasOwnProperty.call(fieldSpecs, key)) {
          violations.push({
            field: key,
            code: CONTENT_VALIDATION_CODES.UNKNOWN_FIELD,
            message: `field '${key}' is not permitted by profile '${profileName}'`,
          });
        }
      }

      const validated = Object.create(null);
      for (const [field, spec] of Object.entries(fieldSpecs)) {
        const present = Object.prototype.hasOwnProperty.call(payload, field) && payload[field] !== undefined;
        if (!present) {
          if (spec.required) {
            violations.push({
              field,
              code: CONTENT_VALIDATION_CODES.MISSING_REQUIRED_FIELD,
              message: `required field '${field}' is missing`,
            });
          }
          continue;
        }

        const raw = payload[field];
        if (spec.kind === "text") {
          const res = validateUntrustedText(raw, spec);
          if (!res.valid) violations.push({ field, code: res.code, message: res.reason });
          else validated[field] = res.value;
        } else if (spec.kind === "url") {
          const res = validateUntrustedUrl(raw, {
            allowedHosts: spec.allowedHosts ?? this.policy.allowedHosts,
            allowedSchemes: spec.allowedSchemes ?? this.policy.allowedSchemes,
            allowedPorts: spec.allowedPorts ?? this.policy.allowedPorts,
          });
          if (!res.valid) violations.push({ field, code: res.code, message: res.reason });
          else validated[field] = res.value;
        } else if (spec.kind === "strkey") {
          const res = validateStellarStrKey(raw, spec.allowedTypes ?? ["account", "contract"]);
          if (!res.valid) violations.push({ field, code: res.code, message: res.reason });
          else validated[field] = res.value;
        } else if (spec.kind === "decimal") {
          if (typeof raw !== "string" || raw.length > (spec.maxLength ?? 40) || !DECIMAL_RE.test(raw)) {
            violations.push({
              field,
              code: CONTENT_VALIDATION_CODES.INVALID_AMOUNT,
              message: "must be a non-negative decimal string with at most 7 fractional digits (Stellar stroop precision)",
            });
          } else {
            validated[field] = raw;
          }
        } else {
          // Unknown field spec kind -> fail closed.
          violations.push({
            field,
            code: CONTENT_VALIDATION_CODES.INVALID_TYPE,
            message: `unsupported field validator kind '${spec.kind}'`,
          });
        }
      }

      if (violations.length > 0) {
        return this.#reject(profileName, correlationId, violations);
      }

      // Optional async external verifier (e.g., threat-intel/reputation check) with bounded retry.
      let retriesUsed = 0;
      if (typeof this.externalVerifier === "function") {
        let attempt = 0;
        while (true) {
          try {
            const hookResult = await this.externalVerifier({ profile: profileName, data: { ...validated } });
            if (!hookResult || hookResult.allowed !== true) {
              return this.#reject(
                profileName,
                correlationId,
                [
                  {
                    field: "$",
                    code: hookResult?.code ?? CONTENT_VALIDATION_CODES.VERIFIER_UNAVAILABLE,
                    message: hookResult?.reason ?? "rejected by external content verifier",
                  },
                ],
                attempt,
              );
            }
            retriesUsed = attempt;
            break;
          } catch (err) {
            if (err?.retryable === true && attempt < this.maxRetries) {
              attempt += 1;
              if (this.retryDelayMs > 0) {
                await new Promise((r) => setTimeout(r, this.retryDelayMs * Math.pow(2, attempt - 1)));
              }
              continue;
            }
            // Fail closed when verifier errors or retries exhaust.
            return this.#reject(
              profileName,
              correlationId,
              [
                {
                  field: "$",
                  code: CONTENT_VALIDATION_CODES.VERIFIER_UNAVAILABLE,
                  message: `external content verifier failed closed after ${attempt} retries`,
                },
              ],
              attempt,
            );
          }
        }
      }

      const plainValidated = { ...validated };
      const contentDigest = createHash("sha256").update(JSON.stringify(plainValidated)).digest("hex");
      return {
        valid: true,
        profile: profileName,
        policyVersion: this.policyVersion,
        retriesUsed,
        contentDigest,
        data: Object.freeze(plainValidated),
        violations: [],
      };
    } catch {
      // Ultimate fail-closed safety net: never leak stack or pass through on internal exception.
      return this.#reject(profileName, correlationId, [
        {
          field: "$",
          code: CONTENT_VALIDATION_CODES.INTERNAL_VALIDATION_ERROR,
          message: "content validation failed closed due to internal error",
        },
      ]);
    }
  }

  /**
   * Authorized policy update with previous-version snapshot for safe rollback.
   */
  updatePolicy({ actor, allowedHosts, allowedSchemes, allowedPorts, limits, reason }) {
    authorize(actor, POLICY_WRITE_ROLES, "content:policy:write");
    if (allowedHosts !== undefined && !Array.isArray(allowedHosts)) {
      throw new ContentPolicyError("allowedHosts must be an array of hostnames.");
    }
    if (allowedSchemes !== undefined) {
      if (!Array.isArray(allowedSchemes) || allowedSchemes.some((s) => s !== "https:" && s !== "http:")) {
        throw new ContentPolicyError("allowedSchemes may only include 'https:' or 'http:'.");
      }
    }

    this.policyHistory.push({
      version: this.policyVersion,
      policy: structuredClone(this.policy),
      replacedAt: this.nowFn().toISOString(),
      replacedBy: actor.id,
      reason: reason ?? "",
    });
    this.policyVersion += 1;
    if (allowedHosts !== undefined) this.policy.allowedHosts = [...allowedHosts];
    if (allowedSchemes !== undefined) this.policy.allowedSchemes = [...allowedSchemes];
    if (allowedPorts !== undefined) this.policy.allowedPorts = [...allowedPorts];
    if (limits !== undefined) this.policy.limits = { ...this.policy.limits, ...limits };

    return { policyVersion: this.policyVersion, allowedHosts: [...this.policy.allowedHosts] };
  }

  /**
   * Roll back to the immediately preceding policy snapshot (authorized only).
   */
  rollbackPolicy({ actor, reason = "operator rollback" }) {
    authorize(actor, POLICY_WRITE_ROLES, "content:policy:write");
    const previous = this.policyHistory.pop();
    if (!previous) {
      throw new ContentPolicyError(
        "No previous content validation policy snapshot available for rollback.",
        CONTENT_VALIDATION_CODES.ROLLBACK_UNAVAILABLE,
        409,
      );
    }
    this.policy = previous.policy;
    this.policyVersion = previous.version;
    return {
      rolledBackToVersion: this.policyVersion,
      actorId: actor.id,
      reason,
      allowedHosts: [...this.policy.allowedHosts],
    };
  }

  /** Inspect redacted quarantine metadata (never stores raw untrusted payload). */
  listQuarantine({ actor }) {
    authorize(actor, QUARANTINE_READ_ROLES, "content:quarantine:read");
    return this.quarantine.map((entry) => structuredClone(entry));
  }

  #reject(profileName, correlationId, violations, retriesUsed = 0) {
    const entry = {
      timestamp: this.nowFn().toISOString(),
      profile: String(profileName ?? "unknown"),
      policyVersion: this.policyVersion,
      correlationId,
      codes: violations.map((v) => v.code),
      violationCount: violations.length,
    };
    if (this.quarantine.length >= this.maxQuarantineEntries) {
      this.quarantine.shift();
    }
    this.quarantine.push(entry);

    return {
      valid: false,
      profile: String(profileName ?? "unknown"),
      policyVersion: this.policyVersion,
      retriesUsed,
      data: null,
      violations,
    };
  }
}
