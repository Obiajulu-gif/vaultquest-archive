import { describe, expect, it } from "vitest";
import { simulatePolicyChange } from "../src/services/policySimulationService.js";

describe("simulatePolicyChange", () => {
  it("previews affected records when tightening policy threshold", () => {
    const res = simulatePolicyChange(
      { hasPermission: true },
      { maxDeposit: 1000 },
      { maxDeposit: 500 },
      [
        { id: "rec-1", amount: 200 },
        { id: "rec-2", amount: 800 },
      ],
    );

    expect(res.totalEvaluated).toBe(2);
    expect(res.affectedCount).toBe(1);
    expect(res.previews[1]).toMatchObject({
      id: "rec-2",
      beforeAllowed: true,
      afterAllowed: false,
      changed: true,
    });
  });

  it("rejects unauthorized callers and invalid bounds", () => {
    expect(() =>
      simulatePolicyChange(
        { hasPermission: false },
        { maxDeposit: 1000 },
        { maxDeposit: 500 },
        [],
      ),
    ).toThrow(/Forbidden/);

    expect(() =>
      simulatePolicyChange(
        { hasPermission: true },
        { maxDeposit: 1000 },
        { maxDeposit: -10 },
        [],
      ),
    ).toThrow(/Invalid/);
  });
});
