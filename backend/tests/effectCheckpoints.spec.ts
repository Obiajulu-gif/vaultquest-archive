import { describe, expect, it, vi } from "vitest";
import {
  CheckpointForgetError,
  EffectCheckpointer,
  EffectOutcomeUnknownError,
  InMemoryCheckpointStore,
} from "../src/worker/effectCheckpoints.js";

// #1225 - durable checkpoints around external side effects.

describe("effect checkpoints (#1225)", () => {
  it("normal: runs once, persists confirmed, and replays without calling the provider", async () => {
    const store = new InMemoryCheckpointStore();
    const cp = new EffectCheckpointer(store);
    const run = vi.fn(async () => "sent");

    const first = await cp.execute({ key: "email:1", run });
    const second = await cp.execute({ key: "email:1", run });

    expect(first).toMatchObject({ status: "executed", result: "sent", dispatches: 1 });
    expect(second).toEqual({ status: "replayed", result: "sent" });
    expect(run).toHaveBeenCalledTimes(1);
    expect((await store.get("email:1"))?.phase).toBe("confirmed");
  });

  it("dispatched is persisted before the provider call", async () => {
    const store = new InMemoryCheckpointStore();
    const cp = new EffectCheckpointer(store);
    let phaseDuringCall: string | undefined;
    await cp.execute({
      key: "hook:1",
      run: async () => {
        phaseDuringCall = (await store.get("hook:1"))?.phase;
        return 1;
      },
    });
    expect(phaseDuringCall).toBe("dispatched");
  });

  it("crash after dispatch: fails closed when the outcome cannot be determined", async () => {
    const store = new InMemoryCheckpointStore();
    await store.put({ key: "email:2", phase: "dispatched", dispatches: 1, result: null, updatedAt: new Date() });
    const run = vi.fn(async () => "sent");
    await expect(new EffectCheckpointer(store).execute({ key: "email:2", run })).rejects.toBeInstanceOf(
      EffectOutcomeUnknownError,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("crash after dispatch: reconcile finds the effect and nothing is re-sent", async () => {
    const store = new InMemoryCheckpointStore();
    await store.put({ key: "email:3", phase: "dispatched", dispatches: 1, result: null, updatedAt: new Date() });
    const run = vi.fn(async () => "sent-again");
    const out = await new EffectCheckpointer(store).execute({
      key: "email:3",
      run,
      reconcile: async () => ({ found: true, result: "sent" }),
    });
    expect(out).toEqual({ status: "reconciled", result: "sent" });
    expect(run).not.toHaveBeenCalled();
    expect((await store.get("email:3"))?.phase).toBe("confirmed");
  });

  it("crash after dispatch: reconcile proves it did not happen, so it re-runs with the same key", async () => {
    const store = new InMemoryCheckpointStore();
    await store.put({ key: "email:4", phase: "dispatched", dispatches: 1, result: null, updatedAt: new Date() });
    const run = vi.fn(async ({ idempotencyKey }: { idempotencyKey: string }) => idempotencyKey);
    const out = await new EffectCheckpointer(store).execute({
      key: "email:4",
      run,
      reconcile: async () => ({ found: false }),
    });
    expect(out).toMatchObject({ status: "executed", result: "email:4", dispatches: 2 });
  });

  it("failure: a thrown effect leaves `dispatched` so a retry cannot blindly repeat it", async () => {
    const store = new InMemoryCheckpointStore();
    const cp = new EffectCheckpointer(store);
    await expect(
      cp.execute({
        key: "email:5",
        run: async () => {
          throw new Error("provider 500");
        },
      }),
    ).rejects.toThrow("provider 500");
    expect((await store.get("email:5"))?.phase).toBe("dispatched");
    await expect(cp.execute({ key: "email:5", run: async () => "x" })).rejects.toBeInstanceOf(EffectOutcomeUnknownError);
  });

  it("rollback: forget clears an unresolved checkpoint but refuses a confirmed one", async () => {
    const store = new InMemoryCheckpointStore();
    const cp = new EffectCheckpointer(store);
    await store.put({ key: "email:6", phase: "dispatched", dispatches: 1, result: null, updatedAt: new Date() });
    await cp.forget("email:6");
    expect(await store.get("email:6")).toBeNull();

    await cp.execute({ key: "email:7", run: async () => "ok" });
    await expect(cp.forget("email:7")).rejects.toBeInstanceOf(CheckpointForgetError);
  });
});
