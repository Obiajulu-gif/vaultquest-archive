import { describe, expect, it, vi } from "vitest";
import {
  SecurityEventInvalidationAuthorizationError,
  SecurityEventInvalidationConflictError,
  SecurityEventInvalidationCoordinator,
  SecurityEventInvalidationValidationError,
} from "../src/services/securityEventInvalidation.js";
import { SecurityRevocationService } from "../src/services/securityRevocationService.js";

const WALLET_A = "GD5DQ6KQZYZTR433567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";
const WALLET_B = "GB5DQ6KQZYZTR433567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";

describe("SecurityEventInvalidationCoordinator (#1233)", () => {
  const maintainer = { id: "maint-1", role: "maintainer" as const };
  const userA = { id: WALLET_A, role: "user" as const, walletAddress: WALLET_A };

  it("normal path: revokes active sessions and invalidates older watermarks while allowing newly issued sessions", async () => {
    let revokedCount = 0;
    const svc = {
      revokeForSecurityEvent: vi.fn(async () => {
        revokedCount += 2;
        return { revokedCount: 2, revokedAt: "2026-06-01T12:00:00.000Z", noOp: false };
      }),
    } as unknown as SecurityRevocationService;

    const coord = new SecurityEventInvalidationCoordinator(svc);
    const receipt = await coord.invalidate(
      maintainer,
      { eventId: "evt-1", walletAddress: WALLET_A, reason: "key_rotation" },
      { nowMs: 1_000_000 },
    );

    expect(receipt.revokedCount).toBe(2);
    expect(receipt.alreadyProcessed).toBe(false);
    expect(revokedCount).toBe(2);
    expect(coord.isSessionValid(WALLET_A, 999_000)).toBe(false);
    expect(coord.isSessionValid(WALLET_A, 1_000_500)).toBe(true);
  });

  it("failure path: rejects invalid inputs and conflicting eventId payloads", async () => {
    const coord = new SecurityEventInvalidationCoordinator();

    await expect(
      coord.invalidate(maintainer, { eventId: "", walletAddress: WALLET_A, reason: "account_compromise" }),
    ).rejects.toThrow(SecurityEventInvalidationValidationError);

    await coord.invalidate(maintainer, {
      eventId: "evt-dup",
      walletAddress: WALLET_A,
      reason: "account_compromise",
    });

    await expect(
      coord.invalidate(maintainer, {
        eventId: "evt-dup",
        walletAddress: WALLET_B,
        reason: "account_compromise",
      }),
    ).rejects.toThrow(SecurityEventInvalidationConflictError);
  });

  it("retry path: retries transient DB revocation errors and deduplicates identical eventId replays", async () => {
    let calls = 0;
    const svc = {
      revokeForSecurityEvent: vi.fn(async () => {
        calls += 1;
        if (calls < 2) throw new Error("prisma_timeout");
        return { revokedCount: 1, revokedAt: "2026-06-01T12:00:00.000Z", noOp: false };
      }),
    } as unknown as SecurityRevocationService;

    const coord = new SecurityEventInvalidationCoordinator(svc);
    const first = await coord.invalidate(
      userA,
      { eventId: "evt-retry", walletAddress: WALLET_A, reason: "suspicious_activity" },
      { nowMs: 5_000, maxAttempts: 3 },
    );
    const replay = await coord.invalidate(
      userA,
      { eventId: "evt-retry", walletAddress: WALLET_A, reason: "suspicious_activity" },
      { nowMs: 6_000 },
    );

    expect(calls).toBe(2);
    expect(first.alreadyProcessed).toBe(false);
    expect(replay.alreadyProcessed).toBe(true);
    expect(replay.revokedBeforeMs).toBe(first.revokedBeforeMs);
  });

  it("authorization path: blocks cross-wallet invalidation by non-maintainers", async () => {
    const coord = new SecurityEventInvalidationCoordinator();
    await expect(
      coord.invalidate(userA, {
        eventId: "evt-cross",
        walletAddress: WALLET_B,
        reason: "admin_forced_logout",
      }),
    ).rejects.toThrow(SecurityEventInvalidationAuthorizationError);
  });
});
