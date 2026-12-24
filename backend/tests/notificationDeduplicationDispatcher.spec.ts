import { describe, expect, it } from "vitest";
import {
  NotificationAuthorizationError,
  NotificationDeduplicationDispatcher,
  NotificationValidationError,
  verifyDeliveryReceiptSignature,
} from "../src/services/notificationDeduplicationDispatcher.js";

const SECRET = "test-receipt-hmac-secret-0123456789";
const WALLET_A = "GD5DQ6KQZYZTR433567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";
const WALLET_B = "GB5DQ6KQZYZTR433567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";

describe("NotificationDeduplicationDispatcher (#1230)", () => {
  const maintainer = { id: "maint-1", role: "maintainer" as const };
  const userA = { id: WALLET_A, role: "user" as const, walletAddress: WALLET_A };

  it("normal & deduplication path: delivers once within window and returns verifiable HMAC receipt", async () => {
    const dispatcher = new NotificationDeduplicationDispatcher(SECRET, 60_000);
    let sends = 0;

    const first = await dispatcher.dispatch(
      maintainer,
      {
        notificationId: "notif-1",
        dedupeKey: "draw-won-pool-7",
        recipientWallet: WALLET_A,
        deliveryMethod: "webhook",
        payload: { prize: "100" },
      },
      async () => {
        sends += 1;
      },
      { nowMs: 1_000 },
    );

    expect(first.status).toBe("delivered");
    expect(first.deduplicated).toBe(false);
    expect(first.receipt).not.toBeNull();
    expect(verifyDeliveryReceiptSignature(first.receipt!, SECRET)).toBe(true);

    const dup = await dispatcher.dispatch(
      maintainer,
      {
        notificationId: "notif-2",
        dedupeKey: "draw-won-pool-7",
        recipientWallet: WALLET_A,
        deliveryMethod: "webhook",
        payload: { prize: "100" },
      },
      async () => {
        sends += 1;
      },
      { nowMs: 5_000 },
    );
    expect(dup.deduplicated).toBe(true);
    expect(dup.receipt?.id).toBe(first.receipt?.id);
    expect(sends).toBe(1);
  });

  it("retry & failure path: recovers transient transport errors and reports exhausted without false dedupe cache", async () => {
    const dispatcher = new NotificationDeduplicationDispatcher(SECRET, 60_000);
    let tries = 0;

    const recovered = await dispatcher.dispatch(
      userA,
      {
        notificationId: "notif-retry",
        dedupeKey: "retry-key",
        recipientWallet: WALLET_A,
        deliveryMethod: "in-app",
        payload: {},
      },
      async () => {
        tries += 1;
        if (tries < 2) throw new Error("gateway_502");
      },
      { maxAttempts: 3 },
    );
    expect(recovered.status).toBe("delivered");
    expect(recovered.attempts).toBe(2);

    const exhausted = await dispatcher.dispatch(
      userA,
      {
        notificationId: "notif-fail",
        dedupeKey: "fail-key",
        recipientWallet: WALLET_A,
        deliveryMethod: "email",
        payload: {},
      },
      async () => {
        throw new Error("smtp_down");
      },
      { maxAttempts: 2 },
    );
    expect(exhausted.status).toBe("exhausted");
    expect(exhausted.receipt).toBeNull();

    expect(() => new NotificationDeduplicationDispatcher("short")).toThrow(NotificationValidationError);
  });

  it("authorization path: blocks cross-wallet dispatch by non-maintainers", async () => {
    const dispatcher = new NotificationDeduplicationDispatcher(SECRET, 60_000);
    await expect(
      dispatcher.dispatch(
        userA,
        {
          notificationId: "notif-cross",
          dedupeKey: "k1",
          recipientWallet: WALLET_B,
          deliveryMethod: "push",
          payload: {},
        },
        async () => {},
      ),
    ).rejects.toThrow(NotificationAuthorizationError);
  });
});
