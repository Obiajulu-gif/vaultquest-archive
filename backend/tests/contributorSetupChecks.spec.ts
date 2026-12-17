import { describe, expect, it } from "vitest";
import { checkNode, isSecretName, runSetupChecks, type SetupSnapshot } from "../src/services/contributorSetupChecks.js";

// #1247 - contributor setup diagnostics.

const good: SetupSnapshot = {
  nodeVersion: "v22.4.0",
  env: { DATABASE_URL: "postgres://user:pw@localhost/db", NODE_ENV: "development" },
  tools: { git: "2.45.0", npm: "10.8.0" },
};

describe("contributor setup checks (#1247)", () => {
  it("normal: a complete setup passes with no warnings", () => {
    const report = runSetupChecks(good);
    expect(report.ok).toBe(true);
    expect(report.warnings).toBe(0);
  });

  it("failure: required problems fail the report and carry a fix", () => {
    const report = runSetupChecks({ ...good, nodeVersion: "v18.19.0", tools: { git: "2.45.0" }, env: {} });
    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok);
    expect(failed.map((c) => c.id)).toEqual(["node", "tool:npm", "env:DATABASE_URL", "env:NODE_ENV"]);
    for (const c of failed) expect(c.fix).toBeTruthy();
  });

  it("optional failures only warn", () => {
    const report = runSetupChecks({ ...good, env: { DATABASE_URL: "x" } });
    expect(report.ok).toBe(true);
    expect(report.warnings).toBe(1);
  });

  it("retry: re-running after a fix passes and output is stable", () => {
    const broken = runSetupChecks({ ...good, tools: {} });
    expect(broken.ok).toBe(false);
    expect(runSetupChecks(good)).toEqual(runSetupChecks(good));
    expect(runSetupChecks({ ...good, tools: { ...good.tools } }).ok).toBe(true);
  });

  it("authorization: secret values never appear in the report", () => {
    const text = JSON.stringify(runSetupChecks(good));
    expect(text).not.toContain("pw@localhost");
    expect(text).toContain("DATABASE_URL is set (value hidden)");
    expect(isSecretName("STELLAR_SECRET_KEY")).toBe(true);
    expect(isSecretName("NODE_ENV")).toBe(false);
  });

  it("edge: unparsable Node versions fail instead of throwing; empty env counts as unset", () => {
    expect(checkNode("not-a-version").ok).toBe(false);
    expect(runSetupChecks({ ...good, env: { DATABASE_URL: "" } }).ok).toBe(false);
  });
});
