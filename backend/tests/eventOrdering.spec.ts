/**
 * #1276 — deterministic event ordering after restarts.
 */
import { describe, expect, it, vi } from "vitest";
import {
  compareEventIds,
  compareRawEvents,
  isAfterWatermark,
  maxCursor,
  orderEvents,
  parseEventId,
  partitionForResume,
} from "../src/services/eventOrdering.js";
import { firstEventIdOfLedger, StellarIndexer, type RawHorizonEvent } from "../src/services/stellarIndexer.js";

const toid = (ledger: number, index: number) =>
  `${((BigInt(ledger) << 32n) + BigInt(index)).toString().padStart(19, "0")}-${String(index).padStart(10, "0")}`;

function ev(id: string, ledger: number, txHash = `tx-${id}`): RawHorizonEvent {
  return { id, ledger, txHash, contractId: "C1", topicXdr: [], valueXdr: "", successful: true };
}

/** Minimal ledger double recording the order events are applied in. */
function fakeLedger() {
  const applied: string[] = [];
  return {
    applied,
    appendChainEvents: vi.fn(async () => undefined),
    reconcileEvents: vi.fn(async (inputs: Array<{ sorobanEventId: string }>) => {
      applied.push(...inputs.map((i) => i.sorobanEventId));
      return inputs.map(() => ({ matched: true }));
    }),
    quarantineEvent: vi.fn(async () => undefined),
    upsertPoolRegistryEntry: vi.fn(async () => undefined),
  };
}

function indexerFor(batches: RawHorizonEvent[][], ledger = fakeLedger(), decode?: (e: RawHorizonEvent) => Record<string, unknown>) {
  let call = 0;
  const source = { fetchEvents: vi.fn(async () => batches[Math.min(call++, batches.length - 1)] ?? []) };
  const indexer = new StellarIndexer({
    ledger: ledger as never,
    source,
    decoder: { decode: decode ?? ((e) => ({ type: "deposit", id: e.id })) },
    retryOptions: { retries: 0 },
  } as never);
  return { indexer, ledger, source };
}

describe("event ordering primitives (#1276)", () => {
  it("orders numerically, not lexically", () => {
    expect(compareEventIds("10-0", "9-0")).toBe(1);
    expect(compareEventIds("9-2", "9-10")).toBe(-1);
    expect(compareEventIds("x", "y")).toBeNull();
    expect(parseEventId("0000000000000000042-0000000003")).toEqual({ major: 42n, minor: 3n });
  });

  it("produces the same order for every permutation of a batch", () => {
    const events = [ev(toid(7, 1), 7), ev(toid(5, 2), 5), ev(toid(5, 1), 5), ev("abc", 6), ev(toid(6, 0), 6)];
    const expected = orderEvents(events).map((e) => e.id);
    expect(expected).toEqual([toid(5, 1), toid(5, 2), toid(6, 0), "abc", toid(7, 1)]);
    for (let i = 0; i < 25; i++) {
      const shuffled = [...events].sort(() => Math.random() - 0.5);
      expect(orderEvents(shuffled).map((e) => e.id)).toEqual(expected);
    }
  });

  it("breaks ties on duplicated ids by txHash so duplicates order stably", () => {
    const a = ev("1-0", 1, "tx-b");
    const b = ev("1-0", 1, "tx-a");
    expect(compareRawEvents(a, b)).toBeGreaterThan(0);
  });

  it("watermark and cursor never regress", () => {
    expect(isAfterWatermark("5-0", null)).toBe(true);
    expect(isAfterWatermark("5-0", "5-0")).toBe(false);
    expect(isAfterWatermark("4-9", "5-0")).toBe(false);
    expect(isAfterWatermark("5-1", "5-0")).toBe(true);
    expect(isAfterWatermark("foreign", "5-0")).toBe(true); // never silently dropped
    expect(maxCursor("10-0", "9-0")).toBe("10-0");
    expect(maxCursor("9-0", "10-0")).toBe("10-0");
    expect(maxCursor(null, "1-0")).toBe("1-0");
  });

  it("partitions a re-delivered batch into stale and fresh", () => {
    const { fresh, stale } = partitionForResume([ev("3-0", 3), ev("1-0", 1), ev("2-0", 2)], "2-0");
    expect(fresh.map((e) => e.id)).toEqual(["3-0"]);
    expect(stale.map((e) => e.id)).toEqual(["1-0", "2-0"]);
  });
});

describe("StellarIndexer ordering across restarts (#1276)", () => {
  it("normal path: applies an out-of-order, unpadded batch in numeric order", async () => {
    const { indexer, ledger } = indexerFor([[ev("10-0", 10), ev("9-0", 9), ev("100-0", 100)]]);
    const result = await indexer.tick();
    expect(ledger.applied).toEqual(["9-0", "10-0", "100-0"]);
    expect(result.cursor).toBe("100-0");
  });

  it("restart path: a restored cursor skips re-delivered events and never rewinds", async () => {
    const batch = [ev(toid(5, 0), 5), ev(toid(6, 0), 6), ev(toid(7, 0), 7)];
    // First process: apply everything, then "crash" and keep only the checkpoint.
    const first = indexerFor([batch]);
    await first.indexer.tick();
    const checkpoint = first.indexer.getCursor();
    expect(checkpoint).toBe(toid(7, 0));

    // Restarted process; a failed-over RPC re-delivers the older events plus one new one.
    const restarted = indexerFor([[...batch].reverse().concat(ev(toid(8, 0), 8))]);
    restarted.indexer.setCursor(checkpoint);
    const result = await restarted.indexer.tick();
    expect(restarted.ledger.applied).toEqual([toid(8, 0)]);
    expect(result.duplicates).toBe(3);
    expect(restarted.indexer.getCursor()).toBe(toid(8, 0));

    // A source that only returns stale events cannot move the cursor backwards.
    const stale = indexerFor([[ev(toid(5, 0), 5)]]);
    stale.indexer.setCursor(checkpoint);
    await stale.indexer.tick();
    expect(stale.indexer.getCursor()).toBe(checkpoint);
    expect(stale.ledger.applied).toEqual([]);
  });

  it("restart equivalence: one run and a crash/restart run apply the same sequence", async () => {
    const all = [1, 2, 3, 4, 5, 6].map((n) => ev(toid(n, 0), n));
    const single = indexerFor([all]);
    await single.indexer.tick();

    const ledger = fakeLedger();
    const a = indexerFor([all.slice(0, 3).reverse()], ledger);
    await a.indexer.tick();
    const b = indexerFor([[...all].reverse()], ledger); // replays everything from scratch
    b.indexer.setCursor(a.indexer.getCursor());
    await b.indexer.tick();

    expect(ledger.applied).toEqual(single.ledger.applied);
  });

  it("failure path: a quarantined event halts before later events; retry resumes in order", async () => {
    let poisoned = true;
    const decode = (e: RawHorizonEvent) => {
      if (e.id === "2-0" && poisoned) throw new Error("bad xdr");
      return { type: "deposit" };
    };
    const batch = [ev("3-0", 3), ev("2-0", 2), ev("1-0", 1)];
    const { indexer, ledger } = indexerFor([batch, batch], fakeLedger(), decode);
    const first = await indexer.tick();
    expect(first.quarantined).toBe(1);
    expect(ledger.applied).toEqual(["1-0"]);
    expect(indexer.getCursor()).toBe("1-0");

    poisoned = false; // operator repaired the decoder; retry the same window
    await indexer.tick();
    expect(ledger.applied).toEqual(["1-0", "2-0", "3-0"]);
    expect(indexer.getCursor()).toBe("3-0");
  });

  it("replayRange ignores the watermark and restores the live cursor afterwards", async () => {
    const { indexer, ledger } = indexerFor([[ev("2-0", 2), ev("1-0", 1)]]);
    indexer.setCursor("9-0");
    await indexer.replayRange(1, 2);
    expect(ledger.applied).toEqual(["1-0", "2-0"]);
    expect(indexer.getCursor()).toBe("9-0");
  });

  it("keeps TOID helpers consistent with the comparator", () => {
    expect(compareEventIds(firstEventIdOfLedger(5), toid(5, 0))).toBeLessThanOrEqual(0);
    expect(compareEventIds(toid(4, 99), firstEventIdOfLedger(5))).toBe(-1);
  });
});
