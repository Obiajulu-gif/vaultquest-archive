import { hasPermission, type Permission, type Role } from './rbac';

export interface ExportRequest { actorId: string; roles: readonly Role[]; ownerId?: string; fields: readonly string[]; }
export interface PrivacySafeExport { schema: 'vaultquest.privacy-export.v1'; generatedAt: string; fields: string[]; records: Record<string, unknown>[]; redactedFields: string[]; }

const SAFE_FIELDS = new Set(['id', 'createdAt', 'updatedAt', 'status', 'asset', 'amount', 'network', 'description']);
const SENSITIVE_FIELDS = new Set(['walletAddress', 'email', 'phone', 'secret', 'token', 'privateKey', 'kycDocument']);

export function createPrivacySafeExport(records: readonly Record<string, unknown>[], request: ExportRequest, now = new Date().toISOString()): PrivacySafeExport {
  const admin = hasPermission(request.roles, 'admin.export.any');
  const own = hasPermission(request.roles, 'own.data.export') && (!request.ownerId || request.ownerId === request.actorId);
  if (!admin && !own) throw new Error('Export is not authorized for this actor.');
  const fields = [...new Set(request.fields)].filter((field) => SAFE_FIELDS.has(field) && !SENSITIVE_FIELDS.has(field));
  if (fields.length === 0) throw new Error('At least one non-sensitive export field is required.');
  const redactedFields = [...new Set(request.fields)].filter((field) => !fields.includes(field));
  return { schema: 'vaultquest.privacy-export.v1', generatedAt: now, fields, redactedFields, records: records.map((record) => Object.fromEntries(fields.map((field) => [field, record[field]]))) };
}


/* ------------------------------------------------------------------------- */
/* #1179: field-level authorized export (v2)                                  */
/*                                                                            */
/* `createPrivacySafeExport` (v1) above is unchanged: it never exports        */
/* personal fields. v2 adds per-field policy so owners can export their own   */
/* personal data, maintainers get masked personal data, and secrets are never */
/* exported by anyone. Callers opt in by switching function; see              */
/* docs/RESILIENCE_AND_EXPORT_HARDENING.md for the migration plan.                        */
/* ------------------------------------------------------------------------- */

export type FieldClass = 'public' | 'personal' | 'secret';
export type FieldDecision = 'included' | 'masked' | 'redacted';
export type RedactionReason = 'secret' | 'unknown-field' | 'missing-permission' | 'not-owner';

export interface FieldPolicy {
  classification: FieldClass;
  /** Extra permission needed on top of export rights (e.g. admin.audit_trail.export). */
  permission?: Permission;
}

export const FIELD_POLICIES: Readonly<Record<string, FieldPolicy>> = {
  id: { classification: 'public' },
  createdAt: { classification: 'public' },
  updatedAt: { classification: 'public' },
  status: { classification: 'public' },
  asset: { classification: 'public' },
  amount: { classification: 'public' },
  network: { classification: 'public' },
  description: { classification: 'public' },
  walletAddress: { classification: 'personal' },
  email: { classification: 'personal' },
  phone: { classification: 'personal' },
  ipAddress: { classification: 'personal', permission: 'admin.audit_trail.export' },
  secret: { classification: 'secret' },
  token: { classification: 'secret' },
  privateKey: { classification: 'secret' },
  kycDocument: { classification: 'secret' },
};

export interface FieldAuthorizedExportRequest {
  actorId: string;
  roles: readonly Role[];
  fields: readonly string[];
  /** Records are matched to the actor through this property. Default 'ownerId'. */
  ownerField?: string;
}

export interface FieldDecisionEntry { field: string; decision: FieldDecision; reason?: RedactionReason }

export interface FieldAuthorizedExport {
  schema: 'vaultquest.privacy-export.v2';
  exportId: string;
  generatedAt: string;
  fields: string[];
  fieldDecisions: FieldDecisionEntry[];
  records: Record<string, unknown>[];
  excludedRecordCount: number;
}

export class ExportAuthorizationError extends Error {
  readonly code = 'EXPORT_FORBIDDEN';
  readonly retryable = false;
  constructor(message: string) { super(message); this.name = 'ExportAuthorizationError'; }
}

/** Keep enough to recognise a value without revealing it: `GABC…WXYZ`, `j***@example.com`. */
export function maskValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  const at = text.indexOf('@');
  if (at > 0) return `${text[0]}***${text.slice(at)}`;
  if (text.length <= 8) return '*'.repeat(text.length);
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}

function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function exportable(value: unknown): unknown {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return value;
}

/**
 * Build an export where every field is individually authorized.
 *
 * - Caller needs `own.data.export` (own records only) or `admin.export.any`.
 * - Non-admins only receive records whose owner field equals their actor id;
 *   records with no owner are excluded (fail closed).
 * - public fields: included. secret fields: always redacted. Unknown fields:
 *   redacted. personal fields: full value for the owner on their own records;
 *   masked for admins viewing other actors' records; fields with an extra
 *   `permission` are redacted without it.
 * - Output is deterministic for the same inputs and `now`, so a retried export
 *   yields the same `exportId` and bytes.
 */
export function createFieldAuthorizedExport(
  records: readonly Record<string, unknown>[],
  request: FieldAuthorizedExportRequest,
  now = new Date().toISOString(),
): FieldAuthorizedExport {
  const admin = hasPermission(request.roles, 'admin.export.any');
  const own = hasPermission(request.roles, 'own.data.export');
  if (!admin && !own) throw new ExportAuthorizationError('Export is not authorized for this actor.');
  if (!request.actorId) throw new ExportAuthorizationError('Export requires an authenticated actor.');

  const ownerField = request.ownerField ?? 'ownerId';
  const requested = [...new Set(request.fields)];
  const fieldDecisions: FieldDecisionEntry[] = [];
  const included: string[] = [];

  for (const field of requested) {
    const policy = Object.prototype.hasOwnProperty.call(FIELD_POLICIES, field) ? FIELD_POLICIES[field] : undefined;
    if (!policy) fieldDecisions.push({ field, decision: 'redacted', reason: 'unknown-field' });
    else if (policy.classification === 'secret') fieldDecisions.push({ field, decision: 'redacted', reason: 'secret' });
    else if (policy.permission && !hasPermission(request.roles, policy.permission)) fieldDecisions.push({ field, decision: 'redacted', reason: 'missing-permission' });
    else {
      included.push(field);
      fieldDecisions.push({ field, decision: policy.classification === 'personal' ? 'masked' : 'included' });
    }
  }
  if (included.length === 0) throw new ExportAuthorizationError('None of the requested fields may be exported.');

  const visible = admin ? records : records.filter((r) => r[ownerField] !== undefined && r[ownerField] === request.actorId);
  const out = visible.map((record) => {
    const isOwner = record[ownerField] === request.actorId;
    return Object.fromEntries(included.map((field) => {
      const value = exportable(record[field]);
      if (FIELD_POLICIES[field].classification === 'personal' && !isOwner) return [field, maskValue(value)];
      return [field, value];
    }));
  });

  // A personal field is reported "included" only if every exported value was unmasked.
  for (const entry of fieldDecisions) {
    if (entry.decision === 'masked' && visible.every((r) => r[ownerField] === request.actorId)) entry.decision = 'included';
  }

  const body = JSON.stringify({ actor: request.actorId, fields: included, records: out, now });
  return {
    schema: 'vaultquest.privacy-export.v2',
    exportId: `exp_${fnv1a(body)}`,
    generatedAt: now,
    fields: included,
    fieldDecisions,
    records: out,
    excludedRecordCount: records.length - visible.length,
  };
}
