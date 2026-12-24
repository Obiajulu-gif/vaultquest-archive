/**
 * Safe dead-letter inspection and retry tooling (issue #1217).
 *
 * Failed jobs are stored with a redacted payload. Inspection only ever exposes
 * redacted entries; retries run the handler against the redacted-safe original
 * reference and record the outcome so retrying is idempotent.
 */
export interface DeadLetterEntry {
  id: string;
  job: string;
  error: string;
  failedAt: string;
  attempts: number;
  payload: Record<string, unknown>;
  retriedAt?: string;
  resolved?: boolean;
}

const SENSITIVE_KEYS = /password|passwd|secret|token|authorization|api[_-]?key|private[_-]?key|confession/i;

export function redactPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (SENSITIVE_KEYS.test(key)) {
      out[key] = "[REDACTED]";
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = redactPayload(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export class DeadLetterStore {
  private readonly entries = new Map<string, DeadLetterEntry>();

  deadLetter(entry: Omit<DeadLetterEntry, "payload"> & { payload: Record<string, unknown> }): DeadLetterEntry {
    const safe: DeadLetterEntry = {
      ...entry,
      payload: redactPayload(entry.payload),
    };
    this.entries.set(safe.id, safe);
    return safe;
  }

  /** Returns redacted entries only — never raw secrets or confession content. */
  inspect(): DeadLetterEntry[] {
    return [...this.entries.values()].map((entry) => ({
      ...entry,
      payload: redactPayload(entry.payload),
    }));
  }

  find(id: string): DeadLetterEntry | undefined {
    const entry = this.entries.get(id);
    return entry ? { ...entry, payload: redactPayload(entry.payload) } : undefined;
  }

  /**
   * Retries a dead-lettered job. Denies entries that lack a reference id so a
   * retry can never replay a payload whose side effects are unknown. Re-tries
   * of an already resolved entry are no-ops.
   */
  async retry(
    id: string,
    handler: (entry: DeadLetterEntry) => Promise<void>,
    now = new Date().toISOString(),
  ): Promise<"retried" | "already_resolved" | "not_found" | "unsafe"> {
    const entry = this.entries.get(id);
    if (!entry) return "not_found";
    if (entry.resolved) return "already_resolved";
    if (typeof entry.payload.referenceId !== "string") return "unsafe";

    await handler({ ...entry, payload: redactPayload(entry.payload) });
    entry.retriedAt = now;
    entry.resolved = true;
    return "retried";
  }
}
