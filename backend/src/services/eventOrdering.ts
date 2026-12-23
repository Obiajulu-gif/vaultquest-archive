/**
 * Deterministic event ordering across restarts (#1276).
 *
 * The indexer must apply chain events in exactly the same order no matter
 * how a batch arrived (RPC page order, failover endpoint, replayed window)
 * and no matter how many times the process restarted in between. Before this
 * module the indexer sorted ids with a plain string comparison, which is only
 * correct for zero-padded Soroban TOIDs (`"10-0" < "9-0"` lexically), and it
 * re-applied events at or before the restored checkpoint, which could move
 * the persisted cursor backwards after a restart.
 *
 * Ordering contract (a strict total order, independent of input order):
 *   1. ledger sequence (decoded from the TOID when the id is TOID-shaped,
 *      otherwise the event's own `ledger` field);
 *   2. numeric event id `<major>-<minor>` (BigInt, so no precision loss and
 *      no dependence on zero padding);
 *   3. ids that are not numeric sort after numeric ids, by code-unit order;
 *   4. finally `txHash`, so even duplicated ids order identically every run.
 *
 * Resume contract: after a restart the indexer passes its restored cursor as
 * the *watermark*. Events that are not strictly after the watermark are
 * already committed and are skipped (reported as duplicates), and the cursor
 * only ever moves forward.
 */

import type { RawHorizonEvent } from "./stellarIndexer.js";

export type ParsedEventId = { major: bigint; minor: bigint };

const NUMERIC_EVENT_ID = /^(\d{1,40})(?:-(\d{1,20}))?$/;

/** Parses `<major>[-<minor>]` numeric ids (Soroban TOIDs and test doubles). */
export function parseEventId(id: string): ParsedEventId | null {
  const match = NUMERIC_EVENT_ID.exec(id);
  if (!match) return null;
  return { major: BigInt(match[1]!), minor: BigInt(match[2] ?? "0") };
}

/** Ledger sequence encoded in a 19-digit TOID (top 32 bits), else null. */
function ledgerFromToid(id: string): number | null {
  const [toid = ""] = id.split("-");
  if (!/^\d{19}$/.test(toid)) return null;
  return Number(BigInt(toid) >> 32n);
}

const cmpBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);
const cmpNum = (a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0);
const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Compares two event ids only. Returns null when the ids are not comparable
 * on their own (either one is non-numeric), so callers never treat an
 * undecidable comparison as "before the watermark".
 */
export function compareEventIds(a: string, b: string): number | null {
  const pa = parseEventId(a);
  const pb = parseEventId(b);
  if (!pa || !pb) return a === b ? 0 : null;
  return cmpBig(pa.major, pb.major) || cmpBig(pa.minor, pb.minor);
}

type OrderableEvent = Pick<RawHorizonEvent, "id" | "ledger" | "txHash">;

/** Strict total order over raw events; see the module contract above. */
export function compareRawEvents(a: OrderableEvent, b: OrderableEvent): number {
  const la = ledgerFromToid(a.id) ?? a.ledger;
  const lb = ledgerFromToid(b.id) ?? b.ledger;
  const byLedger = cmpNum(la, lb);
  if (byLedger) return byLedger;
  const pa = parseEventId(a.id);
  const pb = parseEventId(b.id);
  if (pa && pb) {
    const byId = cmpBig(pa.major, pb.major) || cmpBig(pa.minor, pb.minor);
    if (byId) return byId;
  } else if (pa || pb) {
    return pa ? -1 : 1;
  } else {
    const byId = cmpStr(a.id, b.id);
    if (byId) return byId;
  }
  return cmpStr(a.txHash ?? "", b.txHash ?? "");
}

/** Returns a new array in canonical order; the input is not mutated. */
export function orderEvents<T extends OrderableEvent>(events: readonly T[]): T[] {
  return [...events].sort(compareRawEvents);
}

/**
 * True when `id` is strictly after `watermark`. With no watermark everything
 * is new. Undecidable comparisons (non-numeric ids) are treated as new, so a
 * foreign id format can never cause events to be silently dropped; ledger
 * writes are idempotent, so the worst case is a counted duplicate.
 */
export function isAfterWatermark(id: string, watermark: string | null): boolean {
  if (watermark === null) return true;
  const cmp = compareEventIds(id, watermark);
  return cmp === null ? id !== watermark : cmp > 0;
}

/** Picks the later of two cursors so a cursor never regresses. */
export function maxCursor(current: string | null, candidate: string): string {
  if (current === null) return candidate;
  const cmp = compareEventIds(candidate, current);
  // Undecidable: keep the newest observation (pre-#1276 behaviour).
  return cmp === null || cmp > 0 ? candidate : current;
}

/**
 * Splits a fetched batch into the canonical, not-yet-applied events and the
 * stale ones that a restarted or failed-over source re-delivered.
 */
export function partitionForResume<T extends OrderableEvent>(
  events: readonly T[],
  watermark: string | null
): { fresh: T[]; stale: T[] } {
  const fresh: T[] = [];
  const stale: T[] = [];
  for (const event of orderEvents(events)) {
    (isAfterWatermark(event.id, watermark) ? fresh : stale).push(event);
  }
  return { fresh, stale };
}
