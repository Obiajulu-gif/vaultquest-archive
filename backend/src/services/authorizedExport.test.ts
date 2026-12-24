import { describe, expect, it } from "vitest";
import { ExportAuthorizationError, projectExport } from "./authorizedExport.js";

const rows = [
  { id: "1", wallet: "GALICE", email: "a@example.com", amount: 100 },
  { id: "2", wallet: "GBOB", email: "b@example.com", amount: 200 },
];

const policy = {
  exportRoles: ["auditor", "admin"],
  fields: {
    id: ["auditor", "admin"],
    wallet: ["auditor", "admin"],
    amount: ["auditor", "admin"],
    email: ["admin"],
  },
};

describe("projectExport", () => {
  it("returns only fields authorized for the role", () => {
    expect(projectExport(rows, policy, "auditor")).toEqual([
      { id: "1", wallet: "GALICE", amount: 100 },
      { id: "2", wallet: "GBOB", amount: 200 },
    ]);
  });

  it("omits sensitive fields entirely rather than blanking them", () => {
    const [row] = projectExport(rows, policy, "auditor");
    expect(row).not.toHaveProperty("email");
  });

  it("allows a privileged role to see sensitive fields", () => {
    expect(projectExport(rows, policy, "admin")[0].email).toBe("a@example.com");
  });

  it("denies export to unauthorized roles and handles empty datasets", () => {
    expect(() => projectExport(rows, policy, "viewer")).toThrow(ExportAuthorizationError);
    expect(projectExport([], policy, "auditor")).toEqual([]);
  });
});
