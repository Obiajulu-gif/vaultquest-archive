/**
 * Deterministic ordering for mixed-status lists (#1234).
 *
 * Status rank comes first, then newest activity, then a stable id tie-breaker.
 * The comparator never returns 0 for distinct ids, so equal-status rows keep a
 * reproducible order across pages and requests.
 */
export interface StatusedItem {
  id: string;
  status: string;
  updatedAt?: string | number | Date;
  createdAt?: string | number | Date;
}

const DEFAULT_ORDER: readonly string[] = [
  "pending",
  "active",
  "processing",
  "confirmed",
  "completed",
  "failed",
  "cancelled",
];

export interface OrderingOptions {
  statusOrder?: readonly string[];
}

function timestamp(value: string | number | Date | undefined): number {
  if (value === undefined) return 0;
  const parsed = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

export function compareByStatus<T extends StatusedItem>(
  a: T,
  b: T,
  options: OrderingOptions = {},
): number {
  const order = options.statusOrder ?? DEFAULT_ORDER;
  const rankA = order.indexOf(a.status);
  const rankB = order.indexOf(b.status);
  const safeRankA = rankA === -1 ? order.length : rankA;
  const safeRankB = rankB === -1 ? order.length : rankB;
  if (safeRankA !== safeRankB) return safeRankA - safeRankB;

  const recencyA = Math.max(timestamp(a.updatedAt), timestamp(a.createdAt));
  const recencyB = Math.max(timestamp(b.updatedAt), timestamp(b.createdAt));
  if (recencyA !== recencyB) return recencyB - recencyA;

  return a.id.localeCompare(b.id);
}

export function sortByStatus<T extends StatusedItem>(
  items: readonly T[],
  options: OrderingOptions = {},
): T[] {
  return [...items].sort((a, b) => compareByStatus(a, b, options));
}
