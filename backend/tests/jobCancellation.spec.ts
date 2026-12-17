import { describe, expect, it, vi } from "vitest";
import { JobCancelledError, runCancellable } from "../src/worker/jobCancellation.js";

// #1224 - cancellation cleanup for long jobs.

describe("job cancellation cleanup (#1224)", () => {
  it("normal: completes and does not run cleanups", async () => {
    const cleanup = vi.fn();
    const out = await runCancellable(async (scope) => {
      scope.onCleanup("tmp", cleanup);
      return 42;
    });
    expect(out).toEqual({ status: "completed", result: 42, cleanupErrors: [] });
    expect(cleanup).not.toHaveBeenCalled();
  });

  it("cancel: stops at the next checkpoint and runs cleanups newest-first", async () => {
    const order: string[] = [];
    const ac = new AbortController();
    const out = await runCancellable(
      async (scope) => {
        scope.onCleanup("lease", () => void order.push("lease"));
        scope.onCleanup("tempfile", () => void order.push("tempfile"));
        ac.abort("operator");
        scope.throwIfCancelled();
        order.push("not-reached");
      },
      { signal: ac.signal },
    );
    expect(out).toEqual({ status: "cancelled", cleaned: ["tempfile", "lease"], cleanupErrors: [] });
    expect(order).toEqual(["tempfile", "lease"]);
  });

  it("cancel: a signal already aborted before start still cleans and reports cancelled", async () => {
    const ac = new AbortController();
    ac.abort();
    const cleanup = vi.fn();
    const out = await runCancellable(
      async (scope) => {
        scope.onCleanup("x", cleanup);
        scope.throwIfCancelled();
      },
      { signal: ac.signal },
    );
    expect(out.status).toBe("cancelled");
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("failure: cleanups run and the original error is rethrown unchanged", async () => {
    const cleanup = vi.fn();
    const boom = new Error("boom");
    await expect(
      runCancellable(async (scope) => {
        scope.onCleanup("partial-rows", cleanup);
        throw boom;
      }),
    ).rejects.toBe(boom);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("a failing cleanup does not skip the others and is reported by code only", async () => {
    const ran: string[] = [];
    const ac = new AbortController();
    const out = await runCancellable(
      async (scope) => {
        scope.onCleanup("first", () => void ran.push("first"));
        scope.onCleanup("bad", () => {
          throw new Error("secret detail");
        });
        ac.abort();
        scope.throwIfCancelled();
      },
      { signal: ac.signal },
    );
    expect(ran).toEqual(["first"]);
    expect(out).toMatchObject({ status: "cancelled", cleaned: ["first"], cleanupErrors: [{ name: "bad", code: "ERROR" }] });
    expect(JSON.stringify(out)).not.toContain("secret detail");
  });

  it("a hanging cleanup is cut off after the timeout and the rest still run", async () => {
    const ac = new AbortController();
    const out = await runCancellable(
      async (scope) => {
        scope.onCleanup("fast", () => {});
        scope.onCleanup("hang", () => new Promise<void>(() => {}));
        ac.abort();
        scope.throwIfCancelled();
      },
      { signal: ac.signal, cleanupTimeoutMs: 20 },
    );
    expect(out).toMatchObject({ status: "cancelled", cleaned: ["fast"], cleanupErrors: [{ name: "hang", code: "TIMEOUT" }] });
  });

  it("a disposed cleanup is not run, and cleanupOnSuccess runs scratch cleanups", async () => {
    const kept = vi.fn();
    const disposed = vi.fn();
    await runCancellable(
      async (scope) => {
        scope.onCleanup("kept", kept);
        scope.onCleanup("disposed", disposed)();
      },
      { cleanupOnSuccess: true },
    );
    expect(kept).toHaveBeenCalledTimes(1);
    expect(disposed).not.toHaveBeenCalled();
  });

  it("JobCancelledError carries a stable code", () => {
    expect(new JobCancelledError("x").code).toBe("JOB_CANCELLED");
  });
});
