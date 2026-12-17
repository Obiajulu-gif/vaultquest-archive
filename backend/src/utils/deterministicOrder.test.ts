import { describe, expect, it } from "vitest";
import { sortByStatus } from "./deterministicOrder.js";

const items = [
  { id: "b", status: "confirmed", createdAt: "2026-12-16T10:00:00Z" },
  { id: "a", status: "pending", createdAt: "2026-12-15T10:00:00Z" },
  { id: "c", status: "confirmed", createdAt: "2026-12-16T11:00:00Z" },
  { id: "d", status: "pending", createdAt: "2026-12-15T10:00:00Z" },
];

describe("sortByStatus", () => {
  it("groups by status rank then newest first", () => {
    expect(sortByStatus(items).map((i) => i.id)).toEqual(["a", "d", "c", "b"]);
  });

  it("is deterministic for identical timestamps and statuses", () => {
    const tied = [
      { id: "z", status: "active", createdAt: "2026-12-17T10:00:00Z" },
      { id: "y", status: "active", createdAt: "2026-12-17T10:00:00Z" },
    ];
    expect(sortByStatus(tied).map((i) => i.id)).toEqual(["y", "z"]);
    expect(sortByStatus([...tied].reverse()).map((i) => i.id)).toEqual(["y", "z"]);
  });

  it("places unknown statuses after known ones", () => {
    const mixed = [
      { id: "u", status: "mystery" },
      { id: "k", status: "pending" },
    ];
    expect(sortByStatus(mixed).map((i) => i.id)).toEqual(["k", "u"]);
  });

  it("does not mutate the input", () => {
    const before = items.map((i) => i.id);
    sortByStatus(items);
    expect(items.map((i) => i.id)).toEqual(before);
  });
});
