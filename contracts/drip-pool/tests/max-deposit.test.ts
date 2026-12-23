import { describe, it, expect, beforeEach } from 'vitest';
import { MAX_DEPOSIT, CONTRACT_ERRORS } from '../spec';

// Minimal in-memory harness mirroring the contract's deposit logic so the
// per-user maximum deposit limit can be exercised in isolation.
class DripPoolHarness {
  private balances = new Map<string, bigint>();

  deposit(user: string, amount: bigint): void {
    const current = this.balances.get(user) ?? 0n;
    if (current + amount > MAX_DEPOSIT) {
      throw new Error(CONTRACT_ERRORS.MaxDepositExceeded);
    }
    this.balances.set(user, current + amount);
  }

  balanceOf(user: string): bigint {
    return this.balances.get(user) ?? 0n;
  }
}

describe('DripPool: maximum deposit limit per user', () => {
  let pool: DripPoolHarness;
  const user = 'GUSER0000000000000000000000000000000000000000000000000000001';
  const otherUser = 'GUSER0000000000000000000000000000000000000000000000000000002';

  beforeEach(() => {
    pool = new DripPoolHarness();
  });

  it('accepts a deposit below MAX_DEPOSIT', () => {
    const amount = MAX_DEPOSIT / 2n;
    expect(() => pool.deposit(user, amount)).not.toThrow();
    expect(pool.balanceOf(user)).toBe(amount);
  });

  it('accepts a deposit that brings the balance exactly to MAX_DEPOSIT', () => {
    expect(() => pool.deposit(user, MAX_DEPOSIT)).not.toThrow();
    expect(pool.balanceOf(user)).toBe(MAX_DEPOSIT);
  });

  it('reverts with MaxDepositExceeded when a deposit would exceed MAX_DEPOSIT', () => {
    expect(() => pool.deposit(user, MAX_DEPOSIT + 1n)).toThrow(
      CONTRACT_ERRORS.MaxDepositExceeded,
    );
    expect(pool.balanceOf(user)).toBe(0n);
  });

  it('uses the existing deposited balance when enforcing the cap', () => {
    const half = MAX_DEPOSIT / 2n;
    expect(() => pool.deposit(user, half)).not.toThrow();

    // Each individual deposit is under the cap, but the cumulative balance
    // would exceed MAX_DEPOSIT, so the second deposit must revert.
    const second = MAX_DEPOSIT - half + 1n;
    expect(second).toBeLessThan(MAX_DEPOSIT);
    expect(() => pool.deposit(user, second)).toThrow(
      CONTRACT_ERRORS.MaxDepositExceeded,
    );
    expect(pool.balanceOf(user)).toBe(half);
  });

  it('tracks the cap independently per user', () => {
    expect(() => pool.deposit(user, MAX_DEPOSIT)).not.toThrow();
    expect(() => pool.deposit(otherUser, MAX_DEPOSIT)).not.toThrow();
    expect(pool.balanceOf(user)).toBe(MAX_DEPOSIT);
    expect(pool.balanceOf(otherUser)).toBe(MAX_DEPOSIT);
  });
});