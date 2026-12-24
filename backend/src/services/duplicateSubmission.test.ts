import { describe, expect, it } from "vitest";
import {
  DuplicateSubmissionError,
  SubmissionGuard,
  withDuplicateGuard,
} from "./duplicateSubmission.js";

describe("SubmissionGuard concurrency", () => {
  it("allows exactly one winner under concurrent claims", () => {
    const guard = new SubmissionGuard();
    const results = Array.from({ length: 20 }, (_, i) => {
      try {
        guard.claim("wallet-1:action-1", `owner-${i}`);
        return "won";
      } catch (err) {
        return err instanceof DuplicateSubmissionError ? "duplicate" : "error";
      }
    });

    expect(results.filter((r) => r === "won")).toHaveLength(1);
    expect(results.filter((r) => r === "duplicate")).toHaveLength(19);
  });

  it("releases a claim after a failed operation so retries can succeed", async () => {
    const guard = new SubmissionGuard();
    await expect(
      withDuplicateGuard(guard, "k", "owner", async () => {
        throw new Error("transient failure");
      }),
    ).rejects.toThrow("transient failure");

    await expect(withDuplicateGuard(guard, "k", "owner", async () => "ok")).resolves.toBe("ok");
  });

  it("denies release from a non-owner (authorization path)", () => {
    const guard = new SubmissionGuard();
    guard.claim("k", "owner");
    expect(guard.release("k", "stranger")).toBe(false);
    expect(guard.isOwner("k", "owner")).toBe(true);
    expect(guard.release("k", "owner")).toBe(true);
  });

  it("holds the claim until the operation resolves", async () => {
    const guard = new SubmissionGuard();
    let release!: () => void;
    const pending = withDuplicateGuard(guard, "k", "owner", async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return "done";
    });

    expect(() => guard.claim("k", "other")).toThrow(DuplicateSubmissionError);
    release();
    await expect(pending).resolves.toBe("done");
  });
});
