import { describe, it, expect } from "vitest";
import { detectSuspiciousHighImpactAction } from "./actionRiskScoring.js";

describe("anomaly detection for suspicious high-impact actions", () => {
  it("does not flag normal low-impact actions", () => {
    const report = detectSuspiciousHighImpactAction({
      actionType: "deposit",
      status: "confirmed",
      retryCount: 0,
      errorCode: null,
    });
    expect(report.suspicious).toBe(false);
    expect(report.reasons).toEqual([]);
  });

  it("flags burst high-impact actions and repeated authorization failures", () => {
    const report = detectSuspiciousHighImpactAction(
      {
        actionType: "withdraw",
        status: "failed",
        retryCount: 2,
        errorCode: "UNAUTHORIZED",
      },
      [
        { actionType: "withdraw", status: "failed", retryCount: 0, errorCode: "UNAUTHORIZED" },
        { actionType: "compensating", status: "failed", retryCount: 0, errorCode: "FORBIDDEN" },
        { actionType: "select_winner", status: "confirmed", retryCount: 0, errorCode: null },
      ],
    );

    expect(report.suspicious).toBe(true);
    expect(report.reasons).toContain("high_impact_burst");
    expect(report.reasons).toContain("repeated_authorization_failures");
  });
});
