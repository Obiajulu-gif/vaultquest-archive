/**
 * Privacy-safe, field-authorized exports (#1244).
 *
 * Export consumers only receive fields explicitly allowed by their role.
 * Sensitive fields are omitted entirely rather than blanked, so an
 * unauthorized caller cannot infer whether a value exists.
 */
export interface ExportRow {
  [field: string]: unknown;
}

export interface ExportPolicy {
  /** Roles allowed to read each field. */
  fields: Record<string, readonly string[]>;
  /** Roles allowed to export at all. */
  exportRoles: readonly string[];
}

export class ExportAuthorizationError extends Error {
  constructor() {
    super("Role is not authorized to export this dataset");
    this.name = "ExportAuthorizationError";
  }
}

export function projectExport<T extends ExportRow>(
  rows: readonly T[],
  policy: ExportPolicy,
  role: string,
): Partial<T>[] {
  if (!policy.exportRoles.includes(role)) throw new ExportAuthorizationError();

  const allowed = Object.entries(policy.fields)
    .filter(([, roles]) => roles.includes(role))
    .map(([field]) => field);

  return rows.map((row) => {
    const out: Partial<T> = {};
    for (const field of allowed) {
      if (field in row) out[field as keyof T] = row[field];
    }
    return out;
  });
}
