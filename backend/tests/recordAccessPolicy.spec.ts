import { describe, expect, it } from "vitest";
import { decideRecordAccess, type Actor, type HiddenRecord } from "../src/services/recordAccessPolicy.js";

// #1222 - authorization tests for hidden records.

const author: Actor = { id: "a1", role: "maintainer" };
const other: Actor = { id: "m2", role: "maintainer" };
const admin: Actor = { id: "adm", role: "admin" };
const user: Actor = { id: "u3", role: "user" };

const record = (over: Partial<HiddenRecord> = {}): HiddenRecord => ({
  authorId: "a1",
  visibility: "maintainers",
  archivedAt: null,
  redactedAt: null,
  ...over,
});

describe("hidden record authorization (#1222)", () => {
  it("normal: any maintainer reads and writes a shared active record", () => {
    for (const actor of [author, other, admin]) {
      expect(decideRecordAccess(actor, record())).toEqual({ allowed: true, canWrite: true, bodyVisible: true });
    }
  });

  it("failure: another author's private record is not_found, never forbidden", () => {
    expect(decideRecordAccess(other, record({ visibility: "private" }))).toEqual({ allowed: false, reason: "not_found" });
    expect(decideRecordAccess(user, record({ visibility: "private" }))).toEqual({ allowed: false, reason: "not_found" });
  });

  it("authorization: non-maintainers are forbidden on shared records", () => {
    expect(decideRecordAccess(user, record())).toEqual({ allowed: false, reason: "forbidden" });
  });

  it("the author keeps access to their private record; admin can read but not write another's", () => {
    expect(decideRecordAccess(author, record({ visibility: "private" }))).toMatchObject({ allowed: true, canWrite: true });
    expect(decideRecordAccess(admin, record({ visibility: "private" }))).toMatchObject({ allowed: true, canWrite: false });
  });

  it("archived records stay readable but become read-only for everyone", () => {
    const archived = record({ archivedAt: new Date("2026-01-01") });
    for (const actor of [author, other, admin]) {
      expect(decideRecordAccess(actor, archived)).toEqual({ allowed: true, canWrite: false, bodyVisible: true });
    }
  });

  it("edge: redacted records hide the body from every role and are read-only", () => {
    const redacted = record({ redactedAt: new Date("2026-01-02") });
    for (const actor of [author, other, admin]) {
      expect(decideRecordAccess(actor, redacted)).toEqual({ allowed: true, canWrite: false, bodyVisible: false });
    }
  });

  it("retry: the same request always gets the same decision", () => {
    const r = record({ visibility: "private" });
    expect(decideRecordAccess(other, r)).toEqual(decideRecordAccess(other, r));
  });
});
