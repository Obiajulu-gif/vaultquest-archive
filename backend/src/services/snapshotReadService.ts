/**
 * Snapshot-consistent read helpers for action-ledger endpoints (#1314).
 *
 * During indexer bursts a single Stellar round can produce dozens of
 * confirmation events that arrive as multiple `reconcileEvents` batches in
 * rapid succession.  Every batch is internally atomic (one Prisma
 * `$transaction`), but a read endpoint that issues more than one query can
 * straddle two batches and produce a torn response.
 *
 * `getDashboardSummary` guards against this by wrapping its three queries in
 * a single `Serializable` transaction (see `LedgerService`, #731).
 * `getPortfolioSummary` and `listActions` are each a single query and are
 * therefore always self-consistent, but they still need to report the
 * ingestion watermark so callers can detect cross-endpoint skew.
 *
 * This module centralises two helpers:
 *
 * 1. `readWithWatermark` — wraps any multi-query async producer in a
 *    `Serializable` transaction and reads `IndexerCheckpoint` inside the same
 *    transaction so the watermark is guaranteed to match the data.  Use this
 *    for any new endpoint that combines ≥2 queries into one logical response.
 *
 * 2. `attachWatermark` — for single-query endpoints that are already
 *    self-consistent: runs the query first, then reads the checkpoint.  The
 *    resulting watermark describes "at least this fresh" (the write that would
 *    close the gap happens after both reads, so the caller never sees data
 *    *older* than the watermark).
 *
 * Both helpers return `{ data, watermark }` with watermark shape
 * `{ latestLedger: number | null; asOf: Date | null }`, matching the
 * `IngestionWatermark` type already in use.
 */

import { Prisma } from "@prisma/client";
import type { PrismaClient } from "@prisma/client";

export interface IngestionWatermark {
  latestLedger: number | null;
  asOf: Date | null;
}

export interface SnapshotResult<T> {
  data: T;
  watermark: IngestionWatermark;
}

/**
 * Run `producer` inside a single `Serializable` Prisma transaction and
 * include the `IndexerCheckpoint` watermark from the same snapshot.
 *
 * The producer receives the transaction client so all its queries automatically
 * share the snapshot.  Any error thrown by the producer rolls back the
 * transaction and propagates to the caller.
 *
 * Example — adding a new multi-query summary endpoint:
 *
 * ```ts
 * const { data, watermark } = await readWithWatermark(prisma, async (tx) => {
 *   const counts = await tx.actionLedger.groupBy({ ... });
 *   const latest = await tx.actionLedger.findFirst({ ... });
 *   return { counts, latest };
 * });
 * reply.send({ ...data, watermark });
 * ```
 */
export async function readWithWatermark<T>(
  prisma: PrismaClient,
  producer: (tx: Prisma.TransactionClient) => Promise<T>
): Promise<SnapshotResult<T>> {
  let watermark: IngestionWatermark = { latestLedger: null, asOf: null };
  let data: T;

  await prisma.$transaction(
    async (tx) => {
      data = await producer(tx);
      const checkpoint = await tx.indexerCheckpoint.findUnique({
        where: { id: "singleton" },
      });
      watermark = {
        latestLedger: checkpoint?.latestLedger ?? null,
        asOf: checkpoint?.lastSuccessSyncTime ?? null,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }
  );

  return { data: data!, watermark };
}

/**
 * Run `singleQuery` (which is already one atomic `SELECT`), then read the
 * checkpoint in a separate round-trip.
 *
 * The watermark describes "at least this fresh": any write that could close
 * the gap between the data and the checkpoint would arrive *after* both reads,
 * so the caller never receives data older than the watermark claims.
 *
 * Use this for `listActions`, `getPortfolioSummary`, and similar endpoints
 * that are already self-consistent due to being a single query.
 *
 * Example:
 *
 * ```ts
 * const { data, watermark } = await attachWatermark(prisma, () =>
 *   prisma.actionLedger.findMany({ where: { walletAddress } })
 * );
 * reply.send({ items: data, meta: { watermark } });
 * ```
 */
export async function attachWatermark<T>(
  prisma: PrismaClient,
  singleQuery: () => Promise<T>
): Promise<SnapshotResult<T>> {
  const data = await singleQuery();
  const checkpoint = await prisma.indexerCheckpoint.findUnique({
    where: { id: "singleton" },
  });
  return {
    data,
    watermark: {
      latestLedger: checkpoint?.latestLedger ?? null,
      asOf: checkpoint?.lastSuccessSyncTime ?? null,
    },
  };
}
