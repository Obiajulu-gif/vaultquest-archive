import { describe, expect, it } from "vitest";
import { diffPermissions, previewPermissionDiff } from "./permissionDiff.js";

describe("diffPermissions", () => {
  it("reports added and removed roles without applying changes", () => {
    const current = { vaults: ["viewer", "editor"] };
    const proposed = { vaults: ["viewer", "admin"] };
    const diff = diffPermissions(current, proposed);

    expect(diff.changes).toEqual([
      { resource: "vaults", added: ["admin"], removed: ["editor"], elevated: true },
    ]);
    expect(current.vaults).toEqual(["viewer", "editor"]);
  });

  it("returns an empty diff for identical policies", () => {
    const diff = diffPermissions({ a: ["reader"] }, { a: ["reader"] });
    expect(diff.changes).toEqual([]);
    expect(previewPermissionDiff(diff)).toEqual(["No permission changes."]);
  });

  it("sorts resources and roles for a stable preview", () => {
    const diff = diffPermissions(
      { b: [], a: [] },
      { b: ["zeta", "admin"], a: ["reader"] },
    );
    expect(diff.changes.map((c) => c.resource)).toEqual(["a", "b"]);
    expect(diff.changes[1].added).toEqual(["admin", "zeta"]);
    expect(previewPermissionDiff(diff)[1]).toContain("[ELEVATED]");
  });

  it("flags removal-only changes as non-elevated", () => {
    const diff = diffPermissions({ a: ["admin"] }, { a: [] });
    expect(diff.summary).toEqual({ added: 0, removed: 1, elevated: 0 });
  });
});
