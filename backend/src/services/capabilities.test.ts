import { describe, expect, it } from "vitest";
import { CapabilityError, CapabilityService } from "./capabilities.js";

const NOW = Date.UTC(2026, 11, 17, 12, 0, 0);
const expected = { action: "withdraw", walletAddress: "GALICE" };

describe("CapabilityService", () => {
  const service = new CapabilityService("test-secret");

  it("verifies a valid, unexpired grant", () => {
    const token = service.grant("withdraw", "GALICE", { ttlMs: 60_000, now: NOW });
    expect(service.verify(token, expected, NOW + 1_000).action).toBe("withdraw");
  });

  it("rejects a tampered token", () => {
    const token = service.grant("withdraw", "GALICE", { ttlMs: 60_000, now: NOW });
    expect(() => service.verify(`${token}x`, expected, NOW)).toThrow(CapabilityError);
  });

  it("rejects an expired grant", () => {
    const token = service.grant("withdraw", "GALICE", { ttlMs: 1_000, now: NOW });
    expect(() => service.verify(token, expected, NOW + 1_000)).toThrow("expired");
  });

  it("rejects a grant used for a different wallet or action", () => {
    const token = service.grant("withdraw", "GALICE", { ttlMs: 60_000, now: NOW });
    expect(() => service.verify(token, { ...expected, walletAddress: "GBOB" }, NOW)).toThrow("scope");
    expect(() => service.verify(token, { ...expected, action: "deposit" }, NOW)).toThrow("scope");
  });

  it("revokes a grant and keeps revocation idempotent for retries", () => {
    const token = service.grant("withdraw", "GALICE", { ttlMs: 60_000, now: NOW });
    const capability = service.verify(token, expected, NOW);
    service.revoke(capability.nonce);
    service.revoke(capability.nonce);
    expect(() => service.verify(token, expected, NOW)).toThrow("revoked");
  });
});
