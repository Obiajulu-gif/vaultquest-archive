import { describe, expect, it } from "vitest";
import { scrubDeep, scrubForViewer, scrubText } from "../src/services/freeTextRedaction.js";

// #1219 - privacy redaction for logs and exports.

const WALLET = "GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVW";
const TX = "a".repeat(64);

describe("free-text redaction (#1219)", () => {
  it("normal: wallets and hashes inside text are replaced, other text is kept", () => {
    const out = scrubText(`deposit from ${WALLET} failed in tx ${TX}: timeout`);
    expect(out).not.toContain(WALLET);
    expect(out).not.toContain(TX);
    expect(out).toMatch(/\[REDACTED_WALLET:[0-9a-f]{16}\]/);
    expect(out).toMatch(/\[REDACTED_TX:[0-9a-f]{16}\]/);
    expect(out.startsWith("deposit from ")).toBe(true);
    expect(out.endsWith(": timeout")).toBe(true);
  });

  it("the same value maps to the same placeholder so logs stay correlatable", () => {
    expect(scrubText(WALLET)).toBe(scrubText(`${WALLET}`));
    expect(scrubText(WALLET)).not.toBe(scrubText(WALLET.replace("GA", "GB")));
  });

  it("failure: non-strings pass through and never throw", () => {
    expect(scrubDeep(42)).toBe(42);
    expect(scrubDeep(null)).toBeNull();
    expect(scrubDeep(undefined)).toBeUndefined();
  });

  it("retry: scrubbing is idempotent", () => {
    const once = scrubText(`${WALLET} ${TX}`);
    expect(scrubText(once)).toBe(once);
  });

  it("export rows: nested objects and arrays are scrubbed, numbers untouched", () => {
    const row = { note: `see ${TX}`, tags: [`by ${WALLET}`, "ok"], nested: { amount: 5, text: WALLET } };
    const out = scrubDeep(row);
    expect(JSON.stringify(out)).not.toContain(WALLET);
    expect(JSON.stringify(out)).not.toContain(TX);
    expect(out.nested.amount).toBe(5);
    expect(out.tags[1]).toBe("ok");
  });

  it("edge: a wallet inside a longer alphanumeric run is not touched", () => {
    const longer = `X${WALLET}Y`;
    expect(scrubText(longer)).toBe(longer);
  });

  it("authorization: only owners and admins see raw text", () => {
    const text = `wallet ${WALLET}`;
    expect(scrubForViewer(text, { role: "user", isOwner: true })).toBe(text);
    expect(scrubForViewer(text, { role: "admin", isOwner: false })).toBe(text);
    expect(scrubForViewer(text, { role: "maintainer", isOwner: false })).not.toContain(WALLET);
  });
});
