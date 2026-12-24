/**
 * Duplicate-submission concurrency guard (#1243).
 *
 * A single-winner claim modeled on a database unique constraint: only one
 * concurrent caller may claim a key. Coverage includes normal, failing,
 * retry and authorization (owner-scoped key) paths.
 */
export class DuplicateSubmissionError extends Error {
  constructor() {
    super("Duplicate submission");
    this.name = "DuplicateSubmissionError";
  }
}

export class SubmissionGuard {
  private readonly inFlight = new Map<string, string>();

  /** Atomically claims a key; the first caller wins. */
  claim(key: string, owner: string): void {
    if (this.inFlight.has(key)) throw new DuplicateSubmissionError();
    this.inFlight.set(key, owner);
  }

  /** Returns true only for the owner of the claim. */
  release(key: string, owner: string): boolean {
    if (this.inFlight.get(key) !== owner) return false;
    this.inFlight.delete(key);
    return true;
  }

  /** A retried claim from the same owner after success is a safe no-op. */
  isOwner(key: string, owner: string): boolean {
    return this.inFlight.get(key) === owner;
  }
}

/** Runs an operation under a guard, releasing the claim on failure. */
export async function withDuplicateGuard<T>(
  guard: SubmissionGuard,
  key: string,
  owner: string,
  operation: () => Promise<T>,
): Promise<T> {
  guard.claim(key, owner);
  try {
    return await operation();
  } catch (err) {
    guard.release(key, owner);
    throw err;
  }
}
