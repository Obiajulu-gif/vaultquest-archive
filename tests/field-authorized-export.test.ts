import { describe, expect, it } from "vitest";
import { createFieldAuthorizedExport, createPrivacySafeExport, ExportAuthorizationError, maskValue } from "../lib/privacy-safe-export";

const NOW = "2026-01-01T00:00:00.000Z";
const records = [
  { id: "r1", ownerId: "alice", amount: 10, walletAddress: "GALICEAAAAAAAAAAAAAAAAAAAAAAAAWXYZ", email: "alice@example.com", privateKey: "S-SECRET", ipAddress: "10.0.0.1" },
  { id: "r2", ownerId: "bob", amount: 20, walletAddress: "GBOBBBBBBBBBBBBBBBBBBBBBBBBBBB1234", email: "bob@example.com", privateKey: "S-SECRET2", ipAddress: "10.0.0.2" },
  { id: "r3", amount: 30, walletAddress: "GORPHANNNNNNNNNNNNNNNNNNNNNNNN0000" },
];

describe("field-level authorized export (#1179)", () => {
  it("normal path: an owner exports their own records with full personal fields", () => {
    const result = createFieldAuthorizedExport(records, { actorId: "alice", roles: ["user"], fields: ["id", "amount", "walletAddress", "email"] }, NOW);
    expect(result.schema).toBe("vaultquest.privacy-export.v2");
    expect(result.records).toEqual([{ id: "r1", amount: 10, walletAddress: records[0].walletAddress, email: "alice@example.com" }]);
    expect(result.excludedRecordCount).toBe(2);
    expect(result.fieldDecisions.every((d) => d.decision === "included")).toBe(true);
  });

  it("maintainers see all records with personal fields of other actors masked", () => {
    const result = createFieldAuthorizedExport(records, { actorId: "maint", roles: ["maintainer"], fields: ["id", "walletAddress", "email"] }, NOW);
    expect(result.records).toHaveLength(3);
    expect(result.records[0]).toEqual({ id: "r1", walletAddress: "GALI…WXYZ", email: "a***@example.com" });
    expect(result.records[2]).toEqual({ id: "r3", walletAddress: "GORP…0000", email: null });
    expect(result.fieldDecisions).toContainEqual({ field: "walletAddress", decision: "masked" });
  });

  it("never exports secrets and redacts unknown fields, with reasons", () => {
    const result = createFieldAuthorizedExport(records, { actorId: "maint", roles: ["maintainer"], fields: ["id", "privateKey", "passwordHash"] }, NOW);
    expect(result.fields).toEqual(["id"]);
    expect(result.fieldDecisions).toEqual([
      { field: "id", decision: "included" },
      { field: "privateKey", decision: "redacted", reason: "secret" },
      { field: "passwordHash", decision: "redacted", reason: "unknown-field" },
    ]);
    expect(JSON.stringify(result.records)).not.toContain("S-SECRET");
  });

  it("authorization path: rejects actors without export rights", () => {
    expect(() => createFieldAuthorizedExport(records, { actorId: "svc", roles: ["service"], fields: ["id"] }, NOW)).toThrow(ExportAuthorizationError);
    expect(() => createFieldAuthorizedExport(records, { actorId: "", roles: ["user"], fields: ["id"] }, NOW)).toThrow(ExportAuthorizationError);
  });

  it("authorization path: fields with an extra permission need it", () => {
    const asUser = createFieldAuthorizedExport(records, { actorId: "alice", roles: ["user"], fields: ["id", "ipAddress"] }, NOW);
    expect(asUser.fieldDecisions).toContainEqual({ field: "ipAddress", decision: "redacted", reason: "missing-permission" });
    const asMaint = createFieldAuthorizedExport(records, { actorId: "maint", roles: ["maintainer"], fields: ["ipAddress"] }, NOW);
    expect(asMaint.fields).toEqual(["ipAddress"]);
    expect(asMaint.records[0]).toEqual({ ipAddress: "********" }); // another actor's personal data is masked
  });

  it("failure path: fails closed when nothing exportable was requested", () => {
    expect(() => createFieldAuthorizedExport(records, { actorId: "alice", roles: ["user"], fields: ["privateKey", "nope"] }, NOW)).toThrow(/None of the requested fields/);
  });

  it("failure path: unserialisable values become null rather than leaking or crashing", () => {
    const result = createFieldAuthorizedExport([{ id: "x", ownerId: "alice", amount: 5n, createdAt: new Date("invalid"), description: () => "fn" }], { actorId: "alice", roles: ["user"], fields: ["id", "amount", "createdAt", "description"] }, NOW);
    expect(result.records[0]).toEqual({ id: "x", amount: "5", createdAt: null, description: null });
  });

  it("retry path: repeated exports are byte-identical with a stable exportId", () => {
    const req = { actorId: "alice", roles: ["user"] as const, fields: ["id", "amount", "amount"] };
    const a = createFieldAuthorizedExport(records, req, NOW);
    const b = createFieldAuthorizedExport(records, req, NOW);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect(a.exportId).toMatch(/^exp_[0-9a-f]{8}$/);
    expect(createFieldAuthorizedExport(records, { ...req, actorId: "bob" }, NOW).exportId).not.toBe(a.exportId);
  });

  it("does not trust prototype keys as field names", () => {
    const result = createFieldAuthorizedExport(records, { actorId: "alice", roles: ["user"], fields: ["id", "__proto__", "constructor"] }, NOW);
    expect(result.fields).toEqual(["id"]);
  });

  it("maskValue handles short, email and long values", () => {
    expect(maskValue(null)).toBeNull();
    expect(maskValue("abc")).toBe("***");
    expect(maskValue("j@x.io")).toBe("j***@x.io");
    expect(maskValue("GABCDEFGHIJK")).toBe("GABC…HIJK");
  });

  it("preserves the v1 contract unchanged", () => {
    const v1 = createPrivacySafeExport([{ id: "1", amount: 10, walletAddress: "G...", email: "x@y.test" }], { actorId: "u1", ownerId: "u1", roles: ["user"], fields: ["id", "amount", "walletAddress", "email"] }, NOW);
    expect(v1).toEqual({ schema: "vaultquest.privacy-export.v1", generatedAt: NOW, fields: ["id", "amount"], redactedFields: ["walletAddress", "email"], records: [{ id: "1", amount: 10 }] });
  });
});
