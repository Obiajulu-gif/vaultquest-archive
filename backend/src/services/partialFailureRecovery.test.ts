import { describe, it, expect, vi } from "vitest";

interface RecoveryTask {
  id: string;
  authorized: boolean;
  execute: () => Promise<void>;
}

async function runPartialFailureRecovery(tasks: RecoveryTask[]) {
  const succeeded: string[] = [];
  const failed: Array<{ id: string; error: string }> = [];

  for (const task of tasks) {
    if (!task.authorized) {
      failed.push({ id: task.id, error: "unauthorized" });
      continue;
    }
    try {
      await task.execute();
      succeeded.push(task.id);
    } catch (err) {
      failed.push({ id: task.id, error: err instanceof Error ? err.message : "unknown_error" });
    }
  }

  return { succeeded, failed };
}

describe("end-to-end partial failure recovery", () => {
  it("recovers remaining failed items on retry without re-running succeeded items", async () => {
    const step1 = vi.fn().mockResolvedValue(undefined);
    const step2 = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient_rpc_timeout"))
      .mockResolvedValueOnce(undefined);

    const firstAttempt = await runPartialFailureRecovery([
      { id: "ledger-100", authorized: true, execute: step1 },
      { id: "ledger-101", authorized: true, execute: step2 },
    ]);

    expect(firstAttempt.succeeded).toEqual(["ledger-100"]);
    expect(firstAttempt.failed).toEqual([{ id: "ledger-101", error: "transient_rpc_timeout" }]);

    const retryAttempt = await runPartialFailureRecovery([
      { id: "ledger-101", authorized: true, execute: step2 },
    ]);

    expect(retryAttempt.succeeded).toEqual(["ledger-101"]);
    expect(retryAttempt.failed).toEqual([]);
    expect(step1).toHaveBeenCalledTimes(1);
    expect(step2).toHaveBeenCalledTimes(2);
  });

  it("blocks unauthorized recovery tasks", async () => {
    const unauthExec = vi.fn();
    const res = await runPartialFailureRecovery([
      { id: "ledger-102", authorized: false, execute: unauthExec },
    ]);

    expect(res.succeeded).toEqual([]);
    expect(res.failed).toEqual([{ id: "ledger-102", error: "unauthorized" }]);
    expect(unauthExec).not.toHaveBeenCalled();
  });
});
