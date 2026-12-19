export type OperationStatus = "pending" | "completed" | "failed" | "retried";

export interface OperationHistoryEntry {
  operationId: string;
  userId: string;
  type: string;
  status: OperationStatus;
  summary: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

const REDACTED_KEYS = new Set([
  "secret",
  "token",
  "apikey",
  "password",
  "privatekey",
  "seedphrase",
  "internalnotes",
  "authorization",
]);

export function redactMetadata(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (REDACTED_KEYS.has(key.toLowerCase())) {
      out[key] = "[REDACTED]";
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      out[key] = redactMetadata(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export class OperationHistoryService {
  private entries: OperationHistoryEntry[] = [];

  record(entry: Omit<OperationHistoryEntry, "createdAt">): OperationHistoryEntry {
    const stored: OperationHistoryEntry = {
      ...entry,
      metadata: redactMetadata(entry.metadata),
      createdAt: new Date().toISOString(),
    };
    this.entries.push(stored);
    return stored;
  }

  listForUser(
    requesterId: string,
    targetUserId: string,
  ): OperationHistoryEntry[] {
    if (!requesterId || requesterId !== targetUserId) {
      throw new Error("Forbidden: cannot view another user's operation history");
    }
    return this.entries.filter((e) => e.userId === targetUserId);
  }
}
