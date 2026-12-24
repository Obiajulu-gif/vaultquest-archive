import { describe, expect, it } from "vitest";
import { LedgerService } from "../src/services/ledger.js";

const WALLET = "GABCDEF1234567890123456789012345678901234567890123456789";
const OTHER_WALLET = "GZYXWVU1234567890123456789012345678901234567890123456789";

function row(
  id: string,
  actionType: string,
  amount: string,
  verifiedPayload: Record<string, unknown> | null = null
) {
  return {
    id,
    walletAddress: WALLET,
    actionType,
    status: "confirmed",
    createdAt: new Date("2026-05-30T00:00:00Z"),
    txHash: `tx-${id}`,
    actionPayload: { vault_id: "pool-A", amount },
    verifiedPayload
  };
}

function summaryFor(rows: unknown[]) {
  const prisma = { actionLedger: { findMany: async () => rows } } as any;
  return new LedgerService(prisma).getPortfolioSummary(WALLET);
}

describe("portfolio balance and ownership invariants (#1216)", () => {
  it("reports nothing for a consistent ledger", async () => {
    const summary = await summaryFor([row("d", "deposit", "100"), row("w", "withdraw", "40")]);

    expect(summary.invariant_violations).toEqual([]);
    expect(summary.total_deposits).toBe(60);
  });

  it("reports a balance driven below zero instead of hiding it", async () => {
    const summary = await summaryFor([row("d", "deposit", "10"), row("w", "withdraw", "25")]);

    expect(summary.active_positions).toEqual([]);
    expect(summary.invariant_violations).toEqual([
      { rule: "NON_NEGATIVE_BALANCE", vault_id: "pool-A", token: "USDC", balance: "-15" }
    ]);
  });

  it("is stable across retries and clears once the missing deposit is confirmed", async () => {
    const rows = [row("d", "deposit", "10"), row("w", "withdraw", "25")];
    expect(await summaryFor(rows)).toEqual(await summaryFor(rows));

    const recovered = await summaryFor([...rows, row("d2", "deposit", "20")]);
    expect(recovered.invariant_violations).toEqual([]);
    expect(recovered.total_deposits).toBe(5);
  });

  it("does not count a payout that the chain event sent to another wallet", async () => {
    const summary = await summaryFor([
      row("mine", "claim", "30", { winner: WALLET, amount: "30" }),
      row("theirs", "claim", "500", { winner: OTHER_WALLET, amount: "500" })
    ]);

    expect(summary.claimable_amount).toBe(30);
    expect(summary.invalid_action_count).toBe(1);
    expect(summary.invariant_violations).toEqual([
      { rule: "PAYOUT_RECIPIENT_MATCH", vault_id: "pool-A", action_id: "theirs" }
    ]);
  });
});
