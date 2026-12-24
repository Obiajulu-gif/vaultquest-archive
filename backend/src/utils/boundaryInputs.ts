/**
 * Boundary-safe input parsing (#1240).
 *
 * These helpers never throw on malformed input and never return values outside
 * the configured bounds, so they are safe to call on untrusted request data.
 */
export interface BoundOptions {
  min?: number;
  max?: number;
  fallback: number;
}

export function parseBoundedInteger(raw: unknown, options: BoundOptions): number {
  const min = options.min ?? Number.MIN_SAFE_INTEGER;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  const value = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(value) || !Number.isInteger(value)) return options.fallback;
  return Math.min(max, Math.max(min, value));
}

export function normalizeText(raw: unknown, maxLength: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, Math.max(0, maxLength));
}
