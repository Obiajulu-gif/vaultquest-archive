/**
 * Permission-diff preview before policy changes (#1238).
 *
 * Compares current and proposed role grants per resource and produces a
 * preview without applying anything. Granting an elevated role is flagged so
 * reviewers can spot privilege escalation before rollout.
 */
export type Policy = Record<string, readonly string[]>;

const ELEVATED_ROLES = new Set(["admin", "owner", "superuser"]);

export interface PermissionChange {
  resource: string;
  added: string[];
  removed: string[];
  elevated: boolean;
}

export interface PermissionDiff {
  changes: PermissionChange[];
  summary: { added: number; removed: number; elevated: number };
}

export function diffPermissions(current: Policy, proposed: Policy): PermissionDiff {
  const resources = new Set([...Object.keys(current), ...Object.keys(proposed)]);
  const changes: PermissionChange[] = [];

  for (const resource of [...resources].sort()) {
    const before = new Set(current[resource] ?? []);
    const after = new Set(proposed[resource] ?? []);
    const added = [...after].filter((role) => !before.has(role)).sort();
    const removed = [...before].filter((role) => !after.has(role)).sort();
    if (added.length === 0 && removed.length === 0) continue;

    changes.push({
      resource,
      added,
      removed,
      elevated: added.some((role) => ELEVATED_ROLES.has(role)),
    });
  }

  return {
    changes,
    summary: {
      added: changes.reduce((n, c) => n + c.added.length, 0),
      removed: changes.reduce((n, c) => n + c.removed.length, 0),
      elevated: changes.filter((c) => c.elevated).length,
    },
  };
}

export function previewPermissionDiff(diff: PermissionDiff): string[] {
  if (diff.changes.length === 0) return ["No permission changes."];
  return diff.changes.map((change) => {
    const parts: string[] = [];
    if (change.added.length) parts.push(`+ ${change.added.join(", ")}`);
    if (change.removed.length) parts.push(`- ${change.removed.join(", ")}`);
    return `${change.resource}: ${parts.join(" | ")}${change.elevated ? " [ELEVATED]" : ""}`;
  });
}
