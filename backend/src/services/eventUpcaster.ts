/**
 * Versioned event replay (#1226).
 *
 * Stored events carry the schema `version` they were written with. Replaying
 * them into projections must apply today's logic to yesterday's events, so
 * each event is upcast step by step (v1 -> v2 -> ...) to the current version
 * before it is applied. Upcasters are pure and registered per event type.
 *
 * Paths:
 *  - normal: an event at an older version is upcast through every step.
 *  - failure: a missing step or a throwing upcaster stops that event with a
 *    typed error; `replayEvents` collects it as a failure and keeps the order
 *    of the rest, so one bad event never silently reorders or drops others.
 *  - retry: replaying the same input twice yields the same output, so a
 *    failed replay can be re-run from the start (projections must be reset).
 *  - authorization: replay is an operator action; `replayEvents` refuses
 *    callers without the `replay` permission before touching any event.
 *
 * Edge cases and recovery: an event newer than the current version is not
 * replayable (`FUTURE_VERSION`) and is reported instead of guessed at; this
 * protects against replaying after a rollback. Events are applied in
 * ascending `seq` regardless of input order.
 */
export interface StoredEvent {
  seq: number;
  type: string;
  version: number;
  payload: Record<string, unknown>;
}

export type Upcaster = (payload: Record<string, unknown>) => Record<string, unknown>;

export type UpcastErrorCode = "FUTURE_VERSION" | "MISSING_UPCASTER" | "UPCASTER_FAILED" | "INVALID_VERSION";

export class UpcastError extends Error {
  constructor(
    public readonly code: UpcastErrorCode,
    public readonly seq: number,
    message: string,
  ) {
    super(message);
    this.name = "UpcastError";
  }
}

/** `registry[type][fromVersion]` upcasts a payload from `fromVersion` to `fromVersion + 1`. */
export type UpcasterRegistry = Record<string, Record<number, Upcaster>>;

export function upcastEvent(
  event: StoredEvent,
  registry: UpcasterRegistry,
  currentVersions: Record<string, number>,
): StoredEvent {
  const target = currentVersions[event.type] ?? 1;
  if (!Number.isInteger(event.version) || event.version < 1) {
    throw new UpcastError("INVALID_VERSION", event.seq, `event ${event.seq} has invalid version ${event.version}`);
  }
  if (event.version > target) {
    throw new UpcastError("FUTURE_VERSION", event.seq, `event ${event.seq} is v${event.version}, newer than supported v${target}`);
  }
  let payload = event.payload;
  for (let v = event.version; v < target; v++) {
    const step = registry[event.type]?.[v];
    if (!step) throw new UpcastError("MISSING_UPCASTER", event.seq, `no ${event.type} upcaster from v${v}`);
    try {
      payload = step(payload);
    } catch (err) {
      throw new UpcastError("UPCASTER_FAILED", event.seq, `${event.type} v${v} upcaster failed: ${(err as Error).message}`);
    }
  }
  return { ...event, version: target, payload };
}

export interface ReplayResult {
  applied: number[];
  failures: Array<{ seq: number; code: UpcastErrorCode }>;
}

export function replayEvents(
  events: StoredEvent[],
  registry: UpcasterRegistry,
  currentVersions: Record<string, number>,
  apply: (event: StoredEvent) => void,
  caller: { permissions: readonly string[] },
): ReplayResult {
  if (!caller.permissions.includes("replay")) {
    throw new Error("replay permission required");
  }
  const result: ReplayResult = { applied: [], failures: [] };
  for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
    try {
      apply(upcastEvent(event, registry, currentVersions));
      result.applied.push(event.seq);
    } catch (err) {
      if (!(err instanceof UpcastError)) throw err;
      result.failures.push({ seq: err.seq, code: err.code });
    }
  }
  return result;
}
