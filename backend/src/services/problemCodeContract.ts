/**
 * Stable problem-details error code contract (#1239), RFC 9457 `application/problem+json`.
 * Complements `src/problemDetails.ts` (response formatting) with a pinned code registry, retry hints and generic authorization detail.
 *
 * Every error answer maps to one code from `PROBLEM_CODES`. Codes are part of
 * the public contract: clients branch on `code`, never on `title` or `detail`,
 * so a code is never renamed or reused; retire it by leaving it in the table.
 *
 * Paths:
 *  - normal: `toProblem("VALIDATION_FAILED", ...)` gives status 422.
 *  - failure: unknown codes and non-Error throwables collapse to
 *    `INTERNAL_ERROR` (500) and never echo the original message.
 *  - retry: retryable codes carry `retryable: true` and a `retryAfterSeconds`
 *    hint (callers send it as `Retry-After`); permanent ones never do.
 *  - authorization: `UNAUTHENTICATED` (401) vs `FORBIDDEN` (403); `detail` for
 *    both is generic so a response never reveals whether a resource exists.
 *
 * Edge cases and recovery: existing responses keep their HTTP status. To
 * migrate a route, wrap its error in `toProblem` and keep the old fields
 * alongside (`legacyError`) for one release; rolling back is removing the wrap.
 */
export interface ProblemCodeSpec {
  status: number;
  title: string;
  retryable: boolean;
}

export const PROBLEM_CODES = {
  VALIDATION_FAILED: { status: 422, title: "Request validation failed", retryable: false },
  UNAUTHENTICATED: { status: 401, title: "Authentication required", retryable: false },
  FORBIDDEN: { status: 403, title: "Not allowed", retryable: false },
  NOT_FOUND: { status: 404, title: "Resource not found", retryable: false },
  CONFLICT: { status: 409, title: "Request conflicts with current state", retryable: false },
  RATE_LIMITED: { status: 429, title: "Too many requests", retryable: true },
  DEPENDENCY_UNAVAILABLE: { status: 503, title: "A dependency is unavailable", retryable: true },
  INTERNAL_ERROR: { status: 500, title: "Internal error", retryable: false },
} as const satisfies Record<string, ProblemCodeSpec>;

export type ProblemCode = keyof typeof PROBLEM_CODES;

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ProblemCode;
  detail?: string;
  instance?: string;
  retryable: boolean;
  retryAfterSeconds?: number;
}

export const PROBLEM_TYPE_BASE = "https://vaultquest.dev/problems/";
export const PROBLEM_CONTENT_TYPE = "application/problem+json";

const GENERIC_DETAIL = new Set<ProblemCode>(["UNAUTHENTICATED", "FORBIDDEN", "INTERNAL_ERROR"]);

export function isProblemCode(value: unknown): value is ProblemCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(PROBLEM_CODES, value);
}

export function toProblem(
  code: string,
  opts: { detail?: string; instance?: string; retryAfterSeconds?: number } = {},
): ProblemDetails {
  const known = isProblemCode(code);
  const resolved: ProblemCode = known ? code : "INTERNAL_ERROR";
  const spec = PROBLEM_CODES[resolved];
  const problem: ProblemDetails = {
    type: `${PROBLEM_TYPE_BASE}${resolved.toLowerCase().replace(/_/g, "-")}`,
    title: spec.title,
    status: spec.status,
    code: resolved,
    retryable: spec.retryable,
  };
  // Generic codes and unknown codes never carry caller-supplied text.
  if (known && !GENERIC_DETAIL.has(resolved) && opts.detail) problem.detail = opts.detail;
  if (opts.instance) problem.instance = opts.instance;
  if (spec.retryable) {
    const secs = opts.retryAfterSeconds;
    problem.retryAfterSeconds = Number.isFinite(secs) && (secs as number) > 0 ? Math.ceil(secs as number) : 1;
  }
  return problem;
}

/** Maps any thrown value; only errors that carry a known `code` keep it. */
export function problemFromError(err: unknown, instance?: string): ProblemDetails {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  if (isProblemCode(code)) {
    const detail = err instanceof Error ? err.message : undefined;
    return toProblem(code, { detail, instance });
  }
  return toProblem("INTERNAL_ERROR", { instance });
}
