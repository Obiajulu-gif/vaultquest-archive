/**
 * Canonical contract specification for cross-stack conformance testing.
 *
 * This module exports the authoritative contract schema derived from
 * contracts/drip-pool/src/lib.rs. Changes to the contract MUST be
 * reflected here first; CI validates backend and wallet types against
 * this spec.
 *
 * @module
 */

// ── Deposit Invariants ──────────────────────────────────────────────────────
//
// A single address may not hold more than MAX_DEPOSIT in cumulative deposits.
// The contract checks the user's existing balance before accepting a deposit
// and reverts with `MaxDepositExceeded` (error code 78) if the limit would be
// exceeded. Backend and wallet types must enforce the same cap.

/** Maximum cumulative deposit per user (i128 as string). */
export const MAX_DEPOSIT = "1000000000000";

// ── Contract Error Codes (Rust Error enum) ──────────────────────────────────

export const CONTRACT_ERRORS = {
  AlreadyInitialized: 1,
  NotInitialized: 2,
  AlreadyJoined: 3,
  NotJoined: 4,
  InvalidAmount: 5,
  Locked: 6,
  LockupActive: 7,
  Unauthorized: 8,
  ThresholdNotMet: 9,
  AlreadySigned: 10,
  ProposalNotFound: 11,
  ProposalExpired: 12,
  InvalidAction: 13,
  TokenNotConfigured: 14,
  AssetMismatch: 15,
  TransferFailed: 16,
  ClaimDeadlinePassed: 17,
  ClaimDeadlineNotReached: 18,
  NoClaimDeadline: 19,
  InvalidDeadline: 20,
  InEmergency: 21,
  NotInEmergency: 22,
  Insolvent: 23,
  IncompatibleConfig: 24,
  GovernanceEpochChanged: 25,
  TimelockNotElapsed: 26,
  StrategyNotSet: 51,
  StrategyVersionUnsupported: 52,
  StrategyPaused: 53,
  RedeemFailed: 54,
  DepositFailed: 55,
  StrategyRotationPending: 56,
  StrategyRotationNotInProgress: 57,
  StrategyUnreconciledPrincipal: 58,
  ExposureCapExceeded: 59,
  StrategyAssetMismatch: 60,
  StrategyCodeHashNotAllowed: 76,
  BalanceVerificationFailed: 77,
  TokenDecimalsNotConfigured: 75,
  InsufficientPrizeReserve: 100,
} as const;

export type ContractErrorCode = keyof typeof CONTRACT_ERRORS;

// ── Escrow State Conformance ───────────────────────────────────────────────

export const ESCROW_STATES = [
  "Unresolved",
  "Resolving",
  "Resolved",
  "Refunded",
  "PendingVerification",
] as const;

export type EscrowState = (typeof ESCROW_STATES)[number];

export const ESCROW_SETTLEMENT_TYPES = [
  "release",
  "distribute",
  "refund",
] as const;

export type EscrowSettlementType = (typeof ESCROW_SETTLEMENT_TYPES)[number];

// ── Event Topics ────────────────────────────────────────────────────────────

export const EVENT_TOPICS = {
  pool_created: ["pool", "created"],
  pool_joined: ["pool", "joined"],
  pool_deposit: ["pool", "deposit"],
  pool_withdrawn: ["pool", "withdrawn"],
  pool_claimed: ["pool", "claimed"],
  pool_payout: ["pool", "payout"],
} as const;

export type EventTopicKey = keyof typeof EVENT_TOPICS;

// ── Event Data Shapes ───────────────────────────────────────────────────────

export interface PoolCreatedEvent {
  topics: ["pool", "created"];
  data: { address: string };
}

export interface PoolJoinedEvent {
  topics: ["pool", "joined"];
  data: { address: string };
}

export interface PoolDepositEvent {
  topics: ["pool", "deposit"];
  data: {
    who: string;
    amount: string; // i128 as string to avoid precision loss
    total_deposited: string;
  };
}

export interface PoolWithdrawnEvent {
  topics: ["pool", "withdrawn"];
  data: {
    who: string;
    amount: string;
  };
}

export interface PoolClaimedEvent {
  topics: ["pool", "claimed"];
  data: {
    who: string;
    amount: string;
  };
}

export interface PoolPayoutEvent {
  topics: ["pool", "payout"];
  data: {
    winner: string;
    prize: string;
  };
}

export type ContractEvent =
  | PoolCreatedEvent
  | PoolJoinedEvent
  | PoolDepositEvent
  | PoolWithdrawnEvent
  | PoolClaimedEvent
  | PoolPayoutEvent;

// ── Struct Shapes (on-chain representation) ─────────────────────────────────

export interface OnChainPool {
  admin: string;
  total_drips: number; // u64
  total_deposited: string; // i128
  created_at: number; // u64
  locked: boolean;
  proposal_nonce: number; // u32
  distributable_yield: string; // i128
}

export interface OnChainParticipant {
  joined_at: number; // u64
  deposited: string; // i128
  claimable: string; // i128
  locked_until: number; // u32
  lockup_multiplier: number; // u32
  yield_accrued: string; // i128
}

export interface OnChainRoundingRemainder {
  whole_units: string; // i128 token units
  numerator: string; // i128 fraction numerator
  denominator: string; // i128 frozen round snapshot
}

// ── Contract Method Signatures ──────────────────────────────────────────────

export type ContractMethod =
  | "create"
  | "seed_admin"
  | "propose"
  | "approve"
  | "cancel_proposal"
  | "join"
  | "deposit"
  | "drip"
  | "deposit_with_duration"
  | "claim"
  | "claim_reward"
  | "withdraw"
  | "withdraw_locked"
  | "add_yield"
  | "credit_yield"
  | "draw_winner"
  | "pool"
  | "savings"
  | "admins"
  | "threshold"
  | "round_rounding_remainder";

// ── Cross-Stack Type Mapping ────────────────────────────────────────────────

/** Maps contract action names to backend ActionType values. */
export const CONTRACT_TO_BACKEND: Record<string, string> = {
  deposit: "deposit",
  withdraw: "withdraw",
  create: "create_vault",
  claim: "claim",
  draw_winner: "select_winner",
};

/** Maps contract action names to wallet PoolActionType values. */
export const CONTRACT_TO_WALLET: Record<string, string> = {
  create: "create",
  join: "join",
  deposit: "drip",
  drip: "drip",
  claim: "claim",
  claim_reward: "claim",
  withdraw: "withdraw",
};

/** Maps backend ActionType values to wallet PoolActionType values. */
export const BACKEND_TO_WALLET: Record<string, string> = {
  deposit: "drip",
  withdraw: "withdraw",
  create_vault: "create",
  claim: "claim",
  select_winner: "draw_winner",
  compensating: "compensating",
};

// ── Error Code Mapping ──────────────────────────────────────────────────────

/** Maps contract error codes to backend error codes. */
export const CONTRACT_TO_BACKEND_ERRORS: Record<ContractErrorCode, string> = {
  AlreadyInitialized: "INVALID_PAYLOAD",
  NotInitialized: "INVALID_PAYLOAD",
  AlreadyJoined: "INVALID_PAYLOAD",
  NotJoined: "NOT_FOUND",
  InvalidAmount: "INVALID_PAYLOAD",
  Locked: "REVERTED_ON_CHAIN",
  LockupActive: "REVERTED_ON_CHAIN",
  Unauthorized: "UNAUTHORIZED",
  ThresholdNotMet: "FORBIDDEN",
  AlreadySigned: "INVALID_PAYLOAD",
  ProposalNotFound: "NOT_FOUND",
  ProposalExpired: "INVALID_PAYLOAD",
  InvalidAction: "INVALID_PAYLOAD",
  TokenNotConfigured: "INVALID_PAYLOAD",
  AssetMismatch: "INVALID_PAYLOAD",
  TransferFailed: "REVERTED_ON_CHAIN",
  ClaimDeadlinePassed: "REVERTED_ON_CHAIN",
  ClaimDeadlineNotReached: "REVERTED_ON_CHAIN",
  NoClaimDeadline: "INVALID_PAYLOAD",
  InvalidDeadline: "INVALID_PAYLOAD",
  InEmergency: "REVERTED_ON_CHAIN",
  NotInEmergency: "INVALID_PAYLOAD",
  Insolvent: "REVERTED_ON_CHAIN",
  IncompatibleConfig: "INVALID_PAYLOAD",
  GovernanceEpochChanged: "INVALID_PAYLOAD",
  TimelockNotElapsed: "REVERTED_ON_CHAIN",
  StrategyNotSet: "INVALID_PAYLOAD",
  StrategyVersionUnsupported: "INVALID_PAYLOAD",
  StrategyPaused: "REVERTED_ON_CHAIN",
  RedeemFailed: "REVERTED_ON_CHAIN",
  DepositFailed: "REVERTED_ON_CHAIN",
  StrategyRotationPending: "REVERTED_ON_CHAIN",
  StrategyRotationNotInProgress: "INVALID_PAYLOAD",
  StrategyUnreconciledPrincipal: "REVERTED_ON_CHAIN",
  ExposureCapExceeded: "REVERTED_ON_CHAIN",
  StrategyAssetMismatch: "INVALID_PAYLOAD",
  StrategyCodeHashNotAllowed: "FORBIDDEN",
  BalanceVerificationFailed: "REVERTED_ON_CHAIN",
  TokenDecimalsNotConfigured: "INVALID_PAYLOAD",
  InsufficientPrizeReserve: "VAULT_INSUFFICIENT_YIELD_RESERVE",
};

/** Maps contract error codes to wallet ContractErrorKind values. */
export const CONTRACT_TO_WALLET_ERRORS: Record<ContractErrorCode, string> = {
  AlreadyInitialized: "contract_error",
  NotInitialized: "contract_error",
  AlreadyJoined: "contract_error",
  NotJoined: "contract_error",
  InvalidAmount: "contract_error",
  Locked: "contract_error",
  LockupActive: "contract_error",
  Unauthorized: "signature_rejected",
  ThresholdNotMet: "contract_error",
  AlreadySigned: "contract_error",
  ProposalNotFound: "contract_error",
  ProposalExpired: "contract_error",
  InvalidAction: "contract_error",
  TokenNotConfigured: "contract_error",
  AssetMismatch: "contract_error",
  TransferFailed: "contract_error",
  ClaimDeadlinePassed: "contract_error",
  ClaimDeadlineNotReached: "contract_error",
  NoClaimDeadline: "contract_error",
  InvalidDeadline: "contract_error",
  InEmergency: "contract_error",
  NotInEmergency: "contract_error",
  Insolvent: "contract_error",
  IncompatibleConfig: "contract_error",
  GovernanceEpochChanged: "contract_error",
  TimelockNotElapsed: "contract_error",
  StrategyNotSet: "contract_error",
  StrategyVersionUnsupported: "contract_error",
  StrategyPaused: "contract_error",
  RedeemFailed: "contract_error",
  DepositFailed: "contract_error",
  StrategyRotationPending: "contract_error",
  StrategyRotationNotInProgress: "contract_error",
  StrategyUnreconciledPrincipal: "contract_error",
  ExposureCapExceeded: "contract_error",
  StrategyAssetMismatch: "contract_error",
  StrategyCodeHashNotAllowed: "contract_error",
  BalanceVerificationFailed: "contract_error",
  TokenDecimalsNotConfigured: "contract_error",
  InsufficientPrizeReserve: "contract_error",
};

// ── Validation Helpers ──────────────────────────────────────────────────────

/**
 * Validate that a contract event matches the canonical shape.
 * Returns null if valid, or an error message.
 */
export function validateContractEvent(
  topics: string[],
  data: Record<string, unknown>
): string | null {
  if (topics.length < 2) {
    return "Event must have at least 2 topics";
  }

  const [category, action] = topics;
  if (category !== "pool") {
    return `Expected first topic "pool", got "${category}"`;
  }

  const validActions = ["created", "joined", "deposit", "withdrawn", "claimed", "payout"];
  if (!validActions.includes(action)) {
    return `Unknown event action "${action}"`;
  }

  return null;
}

/**
 * Validate that a contract method exists in the canonical spec.
 * Returns null if valid, or an error message.
 */
export function validateContractMethod(method: string): string | null {
  const validMethods: string[] = [
    "create", "seed_admin", "propose", "approve", "cancel_proposal",
    "join", "deposit", "drip", "deposit_with_duration", "claim",
    "claim_reward", "withdraw", "withdraw_locked", "add_yield",
    "credit_yield", "draw_winner", "pool", "savings", "admins", "threshold",
    "set_token_decimals", "token_decimals",
    "allow_strategy_code_hash", "disallow_strategy_code_hash",
    "allowed_strategy_code_hashes", "is_strategy_code_hash_allowed",
    "set_strategy", "propose_strategy", "validate_strategy",
    "drain_strategy", "reconcile_strategy", "activate_strategy",
    "cancel_strategy_rotation", "deploy_to_strategy", "recall_from_strategy",
    "harvest_strategy", "emergency_recall_strategy",
    "set_min_idle_reserve", "min_idle_reserve",
    "fulfill_withdrawal_queue", "cancel_withdrawal_request",
    "withdrawal_request", "withdrawal_request_of",
    "withdrawal_queue_head", "withdrawal_queue_tail",
    "open_round", "round_deposit", "lock_round", "settle_round",
    "finalize_round", "round_claim", "round", "round_deposit_of", "round_nonce",
    "governance_epoch", "token", "claim_deadline", "claim_deadline_passed",
    "unclaimed_swept", "renew_participant", "renew_instance", "renew_storage",
    "emergency_withdraw", "is_emergency", "emergency_assets",
    "execute_proposal", "set_claim_deadline", "sweep_unclaimed",
    "round_rounding_remainder",
    "config_version",
  ];

  if (!validMethods.includes(method)) {
    return `Unknown contract method "${method}"`;
  }

  return null;
}

/**
 * Validate that a contract error code is within the valid range.
 * Returns null if valid, or an error message.
 */
export function validateContractErrorCode(code: number): string | null {
  if (code < 1 || code > 255) {
    return `Invalid contract error code ${code}; expected 1-255`;
  }
  return null;
}

export function validateEscrowState(state: string): string | null {
  if (!(ESCROW_STATES as readonly string[]).includes(state)) {
    return `Unknown escrow state: ${state}`;
  }
  return null;
}

export function validateEscrowSettlementType(settlementType: string): string | null {
  if (!(ESCROW_SETTLEMENT_TYPES as readonly string[]).includes(settlementType)) {
    return `Unknown escrow settlement type: ${settlementType}`;
  }
  return null;
}
