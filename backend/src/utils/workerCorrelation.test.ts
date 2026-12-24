import { describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { withWorkerCorrelation } from "./workerCorrelation.js";

function fakeLogger() {
  const child = vi.fn(() => fakeLogger() as unknown as Logger);
  return {
    child,
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  } as unknown as Logger;
}

describe("withWorkerCorrelation", () => {
  it("supplies a correlation id to a worker job", async () => {
    const logger = fakeLogger();
    const seen: string[] = [];

    const result = await withWorkerCorrelation(logger, "indexer", async (_log, id) => {
      seen.push(id);
      return "done";
    });

    expect(result).toBe("done");
    expect(seen[0]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reuses an incoming correlation id", async () => {
    const logger = fakeLogger();
    let seen = "";

    await withWorkerCorrelation(
      logger,
      "reconciler",
      async (_log, id) => {
        seen = id;
      },
      "from-api-request",
    );

    expect(seen).toBe("from-api-request");
  });

  it("logs and rethrows worker failures", async () => {
    const logger = fakeLogger();
    const err = new Error("tick failed");

    await expect(
      withWorkerCorrelation(logger, "indexer", async () => {
        throw err;
      }),
    ).rejects.toBe(err);

    expect(logger.error).toHaveBeenCalled();
  });
});
