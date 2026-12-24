import { describe, expect, it, vi } from "vitest";
import { DeadLetterStore, redactPayload } from "./deadLetter.js";

function entry(overrides: Partial<Parameters<DeadLetterStore["deadLetter"]>[0]> = {}) {
  return {
    id: "job-1",
    job: "settlement",
    error: "RPC timeout",
    failedAt: "2026-12-17T12:00:00.000Z",
    attempts: 3,
    payload: { referenceId: "tx-1", amount: 42 },
    ...overrides,
  };
}

describe("redactPayload", () => {
  it("strips secrets and confession content, including nested objects", () => {
    const result = redactPayload({
      password: "hunter2",
      api_key: "abc",
      authorization: "Bearer x",
      confessionText: "private",
      nested: { token: "secret", amount: 5 },
    });
    expect(result).toEqual({
      password: "[REDACTED]",
      api_key: "[REDACTED]",
      authorization: "[REDACTED]",
      confessionText: "[REDACTED]",
      nested: { token: "[REDACTED]", amount: 5 },
    });
  });
});

describe("DeadLetterStore", () => {
  it("inspects entries without exposing raw secrets", () => {
    const store = new DeadLetterStore();
    store.deadLetter(entry({ payload: { referenceId: "tx-1", password: "secret" } }));
    expect(store.inspect()[0].payload.password).toBe("[REDACTED]");
  });

  it("retries a safe entry once and records the outcome", async () => {
    const store = new DeadLetterStore();
    store.deadLetter(entry());
    const handler = vi.fn().mockResolvedValue(undefined);

    expect(await store.retry("job-1", handler)).toBe("retried");
    expect(store.find("job-1")?.resolved).toBe(true);
    expect(await store.retry("job-1", handler)).toBe("already_resolved");
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects retries without a reference and reports missing entries", async () => {
    const store = new DeadLetterStore();
    store.deadLetter(entry({ id: "unsafe", payload: { amount: 1 } }));
    const handler = vi.fn().mockResolvedValue(undefined);

    expect(await store.retry("unsafe", handler)).toBe("unsafe");
    expect(await store.retry("missing", handler)).toBe("not_found");
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not retry failed handlers", async () => {
    const store = new DeadLetterStore();
    store.deadLetter(entry());
    await expect(
      store.retry("job-1", async () => {
        throw new Error("still down");
      }),
    ).rejects.toThrow("still down");
    expect(store.find("job-1")?.resolved).toBeUndefined();
  });
});
