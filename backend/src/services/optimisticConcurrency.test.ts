import { describe, expect, it } from "vitest";
import {
  assertVersion,
  mergeEdits,
  VersionConflictError,
} from "./optimisticConcurrency.js";

describe("assertVersion", () => {
  it("accepts a matching version", () => {
    expect(() => assertVersion(2, 2)).not.toThrow();
  });

  it("rejects a stale version", () => {
    expect(() => assertVersion(2, 3)).toThrow(VersionConflictError);
  });

  it("rejects an invalid expected version", () => {
    expect(() => assertVersion(0, 0)).toThrow("positive integer");
  });
});

describe("mergeEdits", () => {
  const base = { title: "draft", amount: 100, note: "original" };

  it("applies a remote change when the local side is untouched", () => {
    const result = mergeEdits({
      base,
      local: { ...base },
      remote: { ...base, amount: 150 },
    });
    expect(result).toEqual({ value: { ...base, amount: 150 }, conflicts: [] });
  });

  it("keeps a local change when the remote side is untouched", () => {
    const result = mergeEdits({
      base,
      local: { ...base, title: "edited" },
      remote: { ...base },
    });
    expect(result.value.title).toBe("edited");
    expect(result.conflicts).toEqual([]);
  });

  it("reports a field changed on both sides and keeps the local value", () => {
    const result = mergeEdits({
      base,
      local: { ...base, note: "mine" },
      remote: { ...base, note: "theirs" },
    });
    expect(result.value.note).toBe("mine");
    expect(result.conflicts).toEqual(["note"]);
  });

  it("is idempotent when retried with the merged value", () => {
    const first = mergeEdits({
      base,
      local: { ...base, note: "mine" },
      remote: { ...base, note: "theirs" },
    });
    const retry = mergeEdits({ base: first.value, local: first.value, remote: first.value });
    expect(retry.conflicts).toEqual([]);
    expect(retry.value).toEqual(first.value);
  });
});
