import { describe, expect, it } from "vitest";
import { OperationHistoryService } from "../src/services/operationHistoryService.js";

describe("OperationHistoryService", () => {
  it("returns user-visible history with sensitive fields redacted", () => {
    const svc = new OperationHistoryService();
    svc.record({
      operationId: "op-1",
      userId: "user-1",
      type: "withdrawal",
      status: "completed",
      summary: "Withdrew 100 XLM",
      metadata: {
        txHash: "abc123",
        apiKey: "secret-key-value",
        nested: { seedPhrase: "word1 word2", network: "testnet" },
      },
    });

    const history = svc.listForUser("user-1", "user-1");
    expect(history).toHaveLength(1);
    expect(history[0].metadata.txHash).toBe("abc123");
    expect(history[0].metadata.apiKey).toBe("[REDACTED]");
    expect((history[0].metadata.nested as Record<string, unknown>).seedPhrase).toBe(
      "[REDACTED]",
    );
  });

  it("blocks cross-user history reads", () => {
    const svc = new OperationHistoryService();
    expect(() => svc.listForUser("user-2", "user-1")).toThrow(/Forbidden/);
  });
});
