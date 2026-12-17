/**
 * Balance and ownership invariants applied to the portfolio summary (#1216).
 * Violations are reported, never thrown: one bad row must not hide a wallet's
 * other positions.
 */

import type { Amount } from "../amount.js";

export type PortfolioInvariantViolation =
  | { rule: "NON_NEGATIVE_BALANCE"; vault_id: string; token: string; balance: string }
  | { rule: "PAYOUT_RECIPIENT_MATCH"; vault_id: string; action_id: string };

const RECIPIENT_KEYS = ["winner", "recipient", "to"] as const;

/** False only when the finalized event names a recipient other than `walletAddress`. */
export function payoutBelongsToWallet(
  verified: Record<string, unknown>,
  walletAddress: string
): boolean {
  const key = RECIPIENT_KEYS.find((k) => verified[k] !== undefined && verified[k] !== null);
  return key === undefined || String(verified[key]).trim() === walletAddress;
}

/** Vaults whose confirmed withdrawals exceed their confirmed deposits. */
export function findNegativeBalances(
  balances: Record<string, { balance: Amount; token: string }>
): PortfolioInvariantViolation[] {
  return Object.entries(balances)
    .filter(([, position]) => position.balance.raw < 0n)
    .map(([vaultId, position]): PortfolioInvariantViolation => ({
      rule: "NON_NEGATIVE_BALANCE",
      vault_id: vaultId,
      token: position.token,
      balance: position.balance.raw.toString()
    }));
}
