import { describe, expect, it } from "vitest";
import { explainWalletRisk, visibleExplanation } from "../src/services/walletRiskExplanation.js";

// #1248 - explainable risk scoring.

type Act = Parameters<typeof explainWalletRisk>[0][number];
const act = (over: Partial<Act> & { id: string }): Act =>
  ({ actionType: "deposit", status: "confirmed", retryCount: 0, errorCode: null, ...over }) as Act;

describe("wallet risk explanation (#1248)", () => {
  it("normal: low-risk deposits stay low and explain the top factor", () => {
    const e = explainWalletRisk([act({ id: "a" }), act({ id: "b" })]);
    expect(e.level).toBe("low");
    expect(e.score).toBe(5);
    expect(e.contributions[0]).toMatchObject({ code: "action_type:deposit", occurrences: 2, totalPoints: 10 });
    expect(e.summary).toContain("largest factor: action_type:deposit");
  });

  it("failure: a denied withdrawal drives the score and appears for review", () => {
    const e = explainWalletRisk([
      act({ id: "w", actionType: "withdraw", status: "failed", errorCode: "FORBIDDEN", retryCount: 2 }),
      act({ id: "d" }),
    ]);
    expect(e.level).toBe("critical");
    expect(e.requiresReview).toBe(true);
    expect(e.reviewActionIds).toEqual(["w"]);
    expect(e.contributions.map((c) => c.code)).toContain("authorization_denied");
  });

  it("breadth: several reviewable actions raise the score past the worst single one", () => {
    const risky = (id: string) => act({ id, actionType: "withdraw", status: "failed", retryCount: 1 });
    const one = explainWalletRisk([risky("1")]);
    const three = explainWalletRisk([risky("1"), risky("2"), risky("3")]);
    expect(three.score).toBe(Math.min(100, one.score + 10));
  });

  it("retry: output is deterministic regardless of input order", () => {
    const list = [act({ id: "x", actionType: "claim" }), act({ id: "y", actionType: "withdraw", status: "failed" })];
    expect(explainWalletRisk(list)).toEqual(explainWalletRisk([...list].reverse()));
  });

  it("edge: no actions score 0; unscorable actions are counted, not ignored", () => {
    const empty = explainWalletRisk([]);
    expect(empty).toMatchObject({ score: 0, level: "low", summary: "No scored actions." });
    const bad = explainWalletRisk([act({ id: "ok" }), null as unknown as Act]);
    expect(bad.unscored).toBe(1);
    expect(bad.summary).toContain("1 action could not be scored");
  });

  it("authorization: only admin/maintainer see action ids and factors", () => {
    const e = explainWalletRisk([act({ id: "w", actionType: "withdraw", status: "failed", errorCode: "FORBIDDEN" })]);
    expect(visibleExplanation(e, "admin")).toHaveProperty("reviewActionIds");
    const user = visibleExplanation(e, "user");
    expect(user).not.toHaveProperty("reviewActionIds");
    expect(user).not.toHaveProperty("contributions");
    expect(user.level).toBe(e.level);
  });
});
