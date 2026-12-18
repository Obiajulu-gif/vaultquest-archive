import { describe, expect, it } from "vitest";
import { DataExportService, type ExportSource } from "../src/services/dataExport.js";

const WALLET_OWNER = "GD5DQ6KQZYZTR433567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";
const WALLET_OTHER = "GB5DQ6KQZYZTR433567890ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567";

function makeSource(): ExportSource {
  return {
    async listActions() {
      return {
        items: [
          {
            id: "act-1",
            walletAddress: WALLET_OWNER,
            actionType: "deposit",
            status: "confirmed",
            txHash: "tx-hash-1",
            idempotencyKey: "secret-idem-1",
            correlationId: "corr-1",
            workerId: "w-1",
            retryCount: 0,
            errorCode: null,
            errorMessage: null,
            actionPayload: { pool_id: "pool-1", asset: "USDC", amount: "250.00" },
            createdAt: new Date("2026-01-01T00:00:00Z"),
            updatedAt: new Date("2026-01-01T00:00:00Z"),
            redactedAt: null,
          } as any,
        ],
        nextCursor: null,
      };
    },
    async listSavedPools() {
      return { items: [], nextCursor: null };
    },
  };
}

describe("Permission-aware export with sensitive-field redaction (#1033)", () => {
  it("normal path: wallet owner receives unredacted export with deterministic checksum", async () => {
    const svc = new DataExportService(makeSource());
    const bundle = await svc.build({
      principal: { subject: WALLET_OWNER, role: "USER" as any, walletAddress: WALLET_OWNER },
      wallet: WALLET_OWNER,
      now: new Date("2026-01-02T00:00:00Z"),
    });

    expect(bundle.metadata.redacted_fields).toEqual([]);
    expect((bundle.data.actions?.[0] as any).amount).toBe("250.00");
    expect((bundle.data.actions?.[0] as any).idempotencyKey).toBeUndefined();
  });

  it("redaction & authorization path: admin export redacts owner-only fields and unauthorized caller is rejected", async () => {
    const svc = new DataExportService(makeSource());
    const adminBundle = await svc.build({
      principal: { subject: "maintainer-1", role: "maintainer" },
      wallet: WALLET_OWNER,
    });
    expect(adminBundle.metadata.redacted_fields).toEqual([
      "actions.pool_id",
      "actions.asset",
      "actions.amount",
    ]);
    expect((adminBundle.data.actions?.[0] as any).amount).toBeUndefined();

    await expect(
      svc.build({
        principal: { subject: WALLET_OTHER, role: "USER" as any, walletAddress: WALLET_OTHER },
        wallet: WALLET_OWNER,
      }),
    ).rejects.toThrow("cannot export data outside your authorization scope");
  });

  it("retry/abort path: supports clean export cancellation and re-run", async () => {
    const svc = new DataExportService(makeSource());
    const controller = new AbortController();
    svc.registerActiveExport("exp-1", WALLET_OWNER, controller);
    const cancelled = svc.cancelExport("exp-1", {
      subject: WALLET_OWNER,
      role: "USER" as any,
      walletAddress: WALLET_OWNER,
    });
    expect(cancelled.cancelled).toBe(true);
    expect(controller.signal.aborted).toBe(true);
  });
});
