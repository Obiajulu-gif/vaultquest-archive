/**
 * #1225 - durable checkpoints around external side effects.
 *
 * `SideEffectDispatcher` leaves one window open: a worker that crashes after the
 * provider accepted the call but before the ledger recorded it re-runs the
 * effect once its lease expires. A checkpoint closes that window by persisting
 * the phase *before* the external call:
 *
 *   intent      - about to call the provider (nothing has been sent yet)
 *   dispatched  - the call was started; the outcome is unknown after a crash
 *   confirmed   - the provider outcome is known and recorded
 *
 * On replay:
 *   - no checkpoint / `intent`: the call never started, so run it.
 *   - `dispatched`: the outcome is unknown. If a `reconcile` lookup is given
 *     (provider query by idempotency key) it decides; otherwise the effect is
 *     re-run with the same `idempotencyKey` only if `assumeIdempotent` is set
 *     (the provider dedupes on that key). Without either, the replay fails
 *     closed with `EffectOutcomeUnknownError` so an operator can resolve it.
 *   - `confirmed`: nothing runs; the stored result is returned.
 *
 * Authorization/rollback: checkpoints only gate re-execution. `forget` lets an
 * operator drop an `intent`/`dispatched` checkpoint after verifying with the
 * provider; it refuses to drop a `confirmed` one, so completed effects can never
 * be replayed by accident.
 */

export const CHECKPOINT_PHASES = ["intent", "dispatched", "confirmed"] as const;
export type CheckpointPhase = (typeof CHECKPOINT_PHASES)[number];

export interface EffectCheckpoint {
  key: string;
  phase: CheckpointPhase;
  /** Number of times the effect call was started. */
  dispatches: number;
  result: unknown;
  updatedAt: Date;
}

export interface CheckpointStore {
  get(key: string): Promise<EffectCheckpoint | null>;
  put(checkpoint: EffectCheckpoint): Promise<void>;
  delete(key: string): Promise<void>;
}

export class InMemoryCheckpointStore implements CheckpointStore {
  private readonly rows = new Map<string, EffectCheckpoint>();
  async get(key: string) {
    const r = this.rows.get(key);
    return r ? { ...r } : null;
  }
  async put(checkpoint: EffectCheckpoint) {
    this.rows.set(checkpoint.key, { ...checkpoint });
  }
  async delete(key: string) {
    this.rows.delete(key);
  }
}

export class EffectOutcomeUnknownError extends Error {
  constructor(readonly key: string) {
    super(`outcome of side effect ${key} is unknown after a crash; reconcile with the provider`);
    this.name = "EffectOutcomeUnknownError";
  }
}

export class CheckpointForgetError extends Error {
  constructor(key: string) {
    super(`checkpoint ${key} is confirmed and cannot be forgotten`);
    this.name = "CheckpointForgetError";
  }
}

export type CheckpointedResult<T> =
  | { status: "executed"; result: T; dispatches: number }
  | { status: "replayed"; result: unknown }
  | { status: "reconciled"; result: unknown };

export interface CheckpointedEffect<T> {
  key: string;
  /** Performs the external call. Pass `idempotencyKey` to the provider when it supports one. */
  run: (ctx: { idempotencyKey: string }) => Promise<T>;
  /**
   * Looks the effect up at the provider. Return `{ found: true, result }` if it
   * already happened, `{ found: false }` if it provably did not.
   */
  reconcile?: (ctx: { idempotencyKey: string }) => Promise<{ found: true; result: unknown } | { found: false }>;
  /** Opt in when the provider dedupes on `idempotencyKey`, so re-running an unknown outcome is safe. */
  assumeIdempotent?: boolean;
}

export class EffectCheckpointer {
  constructor(
    private readonly store: CheckpointStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async execute<T>(effect: CheckpointedEffect<T>): Promise<CheckpointedResult<T>> {
    const { key } = effect;
    const ctx = { idempotencyKey: key };
    const prior = await this.store.get(key);

    if (prior?.phase === "confirmed") return { status: "replayed", result: prior.result };

    if (prior?.phase === "dispatched") {
      if (effect.reconcile) {
        const found = await effect.reconcile(ctx);
        if (found.found) {
          await this.store.put({ ...prior, phase: "confirmed", result: found.result, updatedAt: this.now() });
          return { status: "reconciled", result: found.result };
        }
        // Provably not performed: safe to run again.
      } else if (!effect.assumeIdempotent) {
        // Without a lookup we can only retry safely when the caller opts in.
        throw new EffectOutcomeUnknownError(key);
      }
    }

    const dispatches = (prior?.dispatches ?? 0) + 1;
    await this.store.put({ key, phase: "intent", dispatches: prior?.dispatches ?? 0, result: null, updatedAt: this.now() });
    // Persist `dispatched` before the call: a crash from here on is "outcome unknown".
    await this.store.put({ key, phase: "dispatched", dispatches, result: null, updatedAt: this.now() });

    const result = await effect.run(ctx);
    await this.store.put({ key, phase: "confirmed", dispatches, result, updatedAt: this.now() });
    return { status: "executed", result, dispatches };
  }

  /** Operator rollback for a checkpoint left in `intent`/`dispatched` after verifying with the provider. */
  async forget(key: string): Promise<void> {
    const row = await this.store.get(key);
    if (row?.phase === "confirmed") throw new CheckpointForgetError(key);
    await this.store.delete(key);
  }
}
