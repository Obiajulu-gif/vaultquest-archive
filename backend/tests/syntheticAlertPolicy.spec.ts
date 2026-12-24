import { describe, expect, it } from "vitest";
import { SyntheticAlertPolicy } from "../src/services/syntheticAlertPolicy.js";

// #1241 - synthetic monitoring alert policy.

const fail = (blame: string | null) => ({ status: "fail" as const, blame });
const pass = { status: "pass" as const, blame: null };

describe("synthetic alert policy (#1241)", () => {
  it("normal: passing runs never alert", () => {
    const p = new SyntheticAlertPolicy();
    expect(p.evaluate(pass).action).toBe("none");
    expect(p.isOpen).toBe(false);
  });

  it("failure: opens after the threshold of consecutive failures, then updates", () => {
    const p = new SyntheticAlertPolicy({ failureThreshold: 2 });
    expect(p.evaluate(fail("indexer")).action).toBe("none");
    expect(p.evaluate(fail("indexer")).action).toBe("open");
    expect(p.evaluate(fail("indexer"))).toMatchObject({ action: "update", consecutiveFailures: 3 });
  });

  it("retry: transient blame needs one extra failure before alerting", () => {
    const p = new SyntheticAlertPolicy({ failureThreshold: 2 });
    expect(p.evaluate(fail("network")).action).toBe("none");
    expect(p.evaluate(fail("network")).action).toBe("none");
    expect(p.evaluate(fail("network")).action).toBe("open");
  });

  it("retry: a pass between failures resets the streak", () => {
    const p = new SyntheticAlertPolicy({ failureThreshold: 2 });
    p.evaluate(fail("ledger_api"));
    p.evaluate(pass);
    expect(p.evaluate(fail("ledger_api")).action).toBe("none");
  });

  it("authorization: auth and CSRF failures alert on the first run", () => {
    expect(new SyntheticAlertPolicy().evaluate(fail("auth_config")).action).toBe("open");
    expect(new SyntheticAlertPolicy().evaluate(fail("middleware_csrf")).action).toBe("open");
  });

  it("recovery: a pass resolves an open alert exactly once", () => {
    const p = new SyntheticAlertPolicy({ failureThreshold: 1 });
    p.evaluate(fail("indexer"));
    expect(p.evaluate(pass).action).toBe("resolve");
    expect(p.evaluate(pass).action).toBe("none");
  });

  it("degraded runs neither open nor close an alert", () => {
    const p = new SyntheticAlertPolicy({ failureThreshold: 1 });
    expect(p.evaluate({ status: "degraded", blame: null }).action).toBe("none");
    p.evaluate(fail("indexer"));
    expect(p.evaluate({ status: "degraded", blame: null }).action).toBe("none");
    expect(p.isOpen).toBe(true);
  });
});
