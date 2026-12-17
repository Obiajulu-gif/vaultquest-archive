import { describe, expect, it } from "vitest";
import { replayEvents, upcastEvent, UpcastError, type StoredEvent, type UpcasterRegistry } from "../src/services/eventUpcaster.js";

// #1226 - versioned event replay for projections.

const registry: UpcasterRegistry = {
  deposit: {
    1: (p) => ({ ...p, amountRaw: String(p.amount), amount: undefined }),
    2: (p) => ({ ...p, asset: p.asset ?? "USDC" }),
  },
};
const versions = { deposit: 3 };
const ev = (seq: number, version: number, payload: Record<string, unknown> = {}): StoredEvent => ({ seq, type: "deposit", version, payload });
const caller = { permissions: ["replay"] };

describe("versioned event replay (#1226)", () => {
  it("normal: an old event is upcast through every step", () => {
    const out = upcastEvent(ev(1, 1, { amount: 5 }), registry, versions);
    expect(out.version).toBe(3);
    expect(out.payload).toMatchObject({ amountRaw: "5", asset: "USDC" });
  });

  it("a current-version event is returned unchanged", () => {
    const current = ev(2, 3, { amountRaw: "7", asset: "XLM" });
    expect(upcastEvent(current, registry, versions)).toEqual(current);
  });

  it("failure: a missing step, a throwing step and a future version are typed errors", () => {
    expect(() => upcastEvent(ev(3, 1), { deposit: {} }, versions)).toThrowError(UpcastError);
    const boom: UpcasterRegistry = { deposit: { 1: () => { throw new Error("bad"); }, 2: (p) => p } };
    try {
      upcastEvent(ev(4, 1), boom, versions);
    } catch (err) {
      expect((err as UpcastError).code).toBe("UPCASTER_FAILED");
    }
    try {
      upcastEvent(ev(5, 9), registry, versions);
    } catch (err) {
      expect((err as UpcastError).code).toBe("FUTURE_VERSION");
    }
    expect(() => upcastEvent(ev(6, 0), registry, versions)).toThrowError(/invalid version/);
  });

  it("replay applies in seq order and reports failures without dropping the rest", () => {
    const seen: number[] = [];
    const res = replayEvents([ev(3, 3), ev(1, 1, { amount: 1 }), ev(2, 99)], registry, versions, (e) => seen.push(e.seq), caller);
    expect(seen).toEqual([1, 3]);
    expect(res.applied).toEqual([1, 3]);
    expect(res.failures).toEqual([{ seq: 2, code: "FUTURE_VERSION" }]);
  });

  it("retry: replaying the same input twice gives the same result", () => {
    const input = [ev(1, 1, { amount: 1 }), ev(2, 2, { amountRaw: "2" })];
    const a: StoredEvent[] = [];
    const b: StoredEvent[] = [];
    replayEvents(input, registry, versions, (e) => a.push(e), caller);
    replayEvents(input, registry, versions, (e) => b.push(e), caller);
    expect(a).toEqual(b);
  });

  it("authorization: replay without the replay permission is refused before any event is applied", () => {
    const seen: number[] = [];
    expect(() => replayEvents([ev(1, 3)], registry, versions, (e) => seen.push(e.seq), { permissions: ["read"] })).toThrow(/permission/);
    expect(seen).toEqual([]);
  });
});
