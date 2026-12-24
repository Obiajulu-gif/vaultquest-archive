/**
 * Conflict resolution for concurrent edits (issue #1220).
 *
 * A focused vertical slice: optimistic concurrency via expected versions plus
 * a field-level three-way merge. The merge only accepts a field when the local
 * and remote values agree, or when only one side changed from the base.
 */
export class VersionConflictError extends Error {
  constructor(
    readonly expected: number,
    readonly actual: number,
  ) {
    super(`Version conflict: expected ${expected}, found ${actual}`);
    this.name = "VersionConflictError";
  }
}

/** Rejects an edit whose expected version is stale. */
export function assertVersion(expected: number, actual: number): void {
  if (!Number.isInteger(expected) || expected < 1) {
    throw new Error("expected version must be a positive integer");
  }
  if (expected !== actual) {
    throw new VersionConflictError(expected, actual);
  }
}

export interface MergeOptions<T> {
  base: T;
  local: T;
  remote: T;
}

export interface MergeResult<T> {
  value: T;
  conflicts: (keyof T)[];
}

/** Three-way merges flat records; conflicting fields keep the local value. */
export function mergeEdits<T extends Record<string, unknown>>(
  options: MergeOptions<T>,
): MergeResult<T> {
  const conflicts: (keyof T)[] = [];
  const merged = { ...options.base } as T;

  for (const key of Object.keys(options.base) as (keyof T)[]) {
    const base = options.base[key];
    const local = options.local[key];
    const remote = options.remote[key];

    if (local === remote) {
      merged[key] = local;
      continue;
    }
    if (local === base) {
      merged[key] = remote;
      continue;
    }
    if (remote === base) {
      merged[key] = local;
      continue;
    }

    conflicts.push(key);
    merged[key] = local;
  }

  return { value: merged, conflicts };
}
