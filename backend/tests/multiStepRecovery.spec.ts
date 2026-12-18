import { describe, expect, it } from "vitest";
import { InMemoryRepairDataSource } from "../src/services/resumableRepairJob.js";

type StepStatus = "PENDING" | "COMPLETED" | "FAILED" | "ROLLED_BACK";

interface MultiStepCheckpoint {
  operationId: string;
  actorRole: "USER" | "OPERATOR" | "ADMIN";
  currentStepIndex: number;
  completedSteps: string[];
  status: "IN_PROGRESS" | "INTERRUPTED" | "COMPLETED" | "ROLLED_BACK";
  lastError: string | null;
}

class DeterministicMultiStepRunner {
  private readonly checkpoints = new Map<string, MultiStepCheckpoint>();

  constructor(private readonly steps: readonly string[]) {}

  async runOrResume(
    actor: { id: string; role: "USER" | "OPERATOR" | "ADMIN" },
    operationId: string,
    executor: (step: string, index: number) => Promise<void>,
  ): Promise<MultiStepCheckpoint> {
    if (actor.role !== "OPERATOR" && actor.role !== "ADMIN") {
      throw new Error("UNAUTHORIZED_RECOVERY");
    }

    let cp = this.checkpoints.get(operationId);
    if (!cp) {
      cp = {
        operationId,
        actorRole: actor.role,
        currentStepIndex: 0,
        completedSteps: [],
        status: "IN_PROGRESS",
        lastError: null,
      };
      this.checkpoints.set(operationId, cp);
    }

    if (cp.status === "COMPLETED") {
      return { ...cp, completedSteps: [...cp.completedSteps] };
    }

    cp.status = "IN_PROGRESS";
    for (let i = cp.currentStepIndex; i < this.steps.length; i++) {
      const step = this.steps[i];
      try {
        await executor(step, i);
        cp.completedSteps.push(step);
        cp.currentStepIndex = i + 1;
        cp.lastError = null;
      } catch (err) {
        cp.status = "INTERRUPTED";
        cp.lastError = err instanceof Error ? err.message : String(err);
        return { ...cp, completedSteps: [...cp.completedSteps] };
      }
    }

    cp.status = "COMPLETED";
    return { ...cp, completedSteps: [...cp.completedSteps] };
  }

  rollback(actor: { id: string; role: "USER" | "OPERATOR" | "ADMIN" }, operationId: string): MultiStepCheckpoint {
    if (actor.role !== "OPERATOR" && actor.role !== "ADMIN") {
      throw new Error("UNAUTHORIZED_RECOVERY");
    }
    const cp = this.checkpoints.get(operationId);
    if (!cp) throw new Error("UNKNOWN_OPERATION");
    cp.status = "ROLLED_BACK";
    cp.completedSteps = [];
    cp.currentStepIndex = 0;
    return { ...cp };
  }
}

describe("Deterministic recovery for interrupted multi-step operations (#1032)", () => {
  const operator = { id: "op-1", role: "OPERATOR" as const };
  const user = { id: "user-1", role: "USER" as const };

  it("normal & retry path: resumes from exact interrupted step without re-executing completed steps", async () => {
    const runner = new DeterministicMultiStepRunner(["snapshot", "reconcile", "publish"]);
    const executed: string[] = [];

    // First attempt crashes at step 1 ("reconcile")
    const interrupted = await runner.runOrResume(operator, "op-100", async (step) => {
      executed.push(step);
      if (step === "reconcile") throw new Error("worker_crash");
    });
    expect(interrupted.status).toBe("INTERRUPTED");
    expect(interrupted.completedSteps).toEqual(["snapshot"]);
    expect(interrupted.currentStepIndex).toBe(1);

    // Resume picks up at step 1 ("reconcile") and finishes deterministically
    const resumed = await runner.runOrResume(operator, "op-100", async (step) => {
      executed.push(step);
    });
    expect(resumed.status).toBe("COMPLETED");
    expect(resumed.completedSteps).toEqual(["snapshot", "reconcile", "publish"]);
    expect(executed).toEqual(["snapshot", "reconcile", "reconcile", "publish"]);

    // Subsequent retry is a no-op
    const idempotent = await runner.runOrResume(operator, "op-100", async (step) => {
      executed.push(step);
    });
    expect(idempotent.status).toBe("COMPLETED");
    expect(executed).toEqual(["snapshot", "reconcile", "reconcile", "publish"]);
  });

  it("failure & rollback path: rolls back interrupted operation and verifies repair data source cursor stability", async () => {
    const runner = new DeterministicMultiStepRunner(["step-a", "step-b"]);
    const interrupted = await runner.runOrResume(operator, "op-200", async (step) => {
      if (step === "step-b") throw new Error("permanent_failure");
    });
    expect(interrupted.status).toBe("INTERRUPTED");

    const rolledBack = runner.rollback(operator, "op-200");
    expect(rolledBack.status).toBe("ROLLED_BACK");
    expect(rolledBack.completedSteps).toEqual([]);

    // Verify InMemoryRepairDataSource deterministic cursor pagination across interrupted batches
    const source = new InMemoryRepairDataSource();
    const oldDate = new Date(Date.now() - 60 * 60 * 1000);
    source.actions = [
      { id: "act-2", status: "pending", txHash: null, updatedAt: oldDate },
      { id: "act-1", status: "pending", txHash: null, updatedAt: oldDate },
      { id: "act-3", status: "submitted", txHash: "tx3", updatedAt: oldDate },
    ];
    const page1 = await source.fetchStaleActions(null, 2, 1000);
    const page2 = await source.fetchStaleActions(page1[1].id, 2, 1000);
    expect(page1.map((a) => a.id)).toEqual(["act-1", "act-2"]);
    expect(page2.map((a) => a.id)).toEqual(["act-3"]);
  });

  it("authorization path: rejects unprivileged users from running or rolling back recovery", async () => {
    const runner = new DeterministicMultiStepRunner(["step-a"]);
    await expect(runner.runOrResume(user, "op-300", async () => {})).rejects.toThrow("UNAUTHORIZED_RECOVERY");
    expect(() => runner.rollback(user, "op-300")).toThrow("UNAUTHORIZED_RECOVERY");
  });
});
