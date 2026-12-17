/**
 * Authorization policy for hidden records (#1222).
 *
 * "Hidden" covers three states of a record: `private` visibility (author
 * only), `archived` (soft-deleted, kept for audit) and `redacted` (body
 * permanently removed). `decideRecordAccess` is the single decision point so
 * the rules can be tested as a matrix instead of through each endpoint.
 *
 * Paths:
 *  - normal: a shared, active record is readable and writable by any maintainer.
 *  - failure: a private record of another author answers `not_found` (never
 *    `forbidden`), so its existence is not revealed.
 *  - retry: decisions are pure; repeating a request gives the same answer.
 *  - authorization: non-maintainers get `forbidden` for shared records and
 *    `not_found` for private ones; admins may read everything but still cannot
 *    write archived or redacted records.
 *
 * Edge cases and recovery: archived and redacted records are read-only for
 * everyone, since archiving and redaction are permanent. The body of a
 * redacted record is withheld from every role (`bodyVisible: false`); only
 * metadata stays readable. Rolling back is not possible by design.
 */
export type Role = "admin" | "maintainer" | "user";

export interface Actor {
  id: string;
  role: Role;
}

export interface HiddenRecord {
  authorId: string;
  visibility: "maintainers" | "private";
  archivedAt: Date | null;
  redactedAt: Date | null;
}

export type AccessDecision =
  | { allowed: true; canWrite: boolean; bodyVisible: boolean }
  | { allowed: false; reason: "not_found" | "forbidden" };

export function decideRecordAccess(actor: Actor, record: HiddenRecord): AccessDecision {
  const isAuthor = actor.id === record.authorId;
  const isMaintainer = actor.role === "maintainer" || actor.role === "admin";

  if (record.visibility === "private" && !isAuthor && actor.role !== "admin") {
    return { allowed: false, reason: "not_found" };
  }
  if (record.visibility === "maintainers" && !isMaintainer) {
    return { allowed: false, reason: "forbidden" };
  }

  const frozen = record.archivedAt !== null || record.redactedAt !== null;
  const canWrite = !frozen && (isAuthor || record.visibility === "maintainers") && isMaintainer;
  return { allowed: true, canWrite, bodyVisible: record.redactedAt === null };
}
