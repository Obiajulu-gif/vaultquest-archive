import { describe, expect, it } from "vitest";
import { PROBLEM_CODES, problemFromError, toProblem } from "../src/services/problemCodeContract.js";

// #1239 - stable problem-details error codes.

describe("problem code contract (#1239)", () => {
  it("normal: a validation problem has a stable code, type and status", () => {
    const p = toProblem("VALIDATION_FAILED", { detail: "amount must be positive", instance: "/api/deposit" });
    expect(p).toMatchObject({ code: "VALIDATION_FAILED", status: 422, retryable: false, detail: "amount must be positive" });
    expect(p.type).toBe("https://vaultquest.dev/problems/validation-failed");
    expect(p.retryAfterSeconds).toBeUndefined();
  });

  it("failure: unknown codes and non-errors collapse to INTERNAL_ERROR without leaking text", () => {
    const p = toProblem("SOMETHING_NEW", { detail: "secret stack trace" });
    expect(p.code).toBe("INTERNAL_ERROR");
    expect(p.status).toBe(500);
    expect(p.detail).toBeUndefined();
    expect(problemFromError("boom").code).toBe("INTERNAL_ERROR");
    expect(problemFromError(new Error("db password leaked")).detail).toBeUndefined();
  });

  it("retry: only retryable codes carry a Retry-After hint", () => {
    expect(toProblem("RATE_LIMITED", { retryAfterSeconds: 2.2 }).retryAfterSeconds).toBe(3);
    expect(toProblem("DEPENDENCY_UNAVAILABLE").retryAfterSeconds).toBe(1);
    expect(toProblem("RATE_LIMITED", { retryAfterSeconds: -5 }).retryAfterSeconds).toBe(1);
    expect(toProblem("CONFLICT", { retryAfterSeconds: 9 }).retryAfterSeconds).toBeUndefined();
  });

  it("authorization: 401 and 403 are distinct and never echo caller detail", () => {
    const unauth = toProblem("UNAUTHENTICATED", { detail: "token for user 7 expired" });
    const forbidden = toProblem("FORBIDDEN", { detail: "vault 9 belongs to someone else" });
    expect(unauth.status).toBe(401);
    expect(forbidden.status).toBe(403);
    expect(unauth.detail).toBeUndefined();
    expect(forbidden.detail).toBeUndefined();
  });

  it("errors with a known code keep it", () => {
    const err = Object.assign(new Error("vault missing"), { code: "NOT_FOUND" });
    expect(problemFromError(err, "/v/1")).toMatchObject({ code: "NOT_FOUND", status: 404, detail: "vault missing", instance: "/v/1" });
  });

  it("contract: codes are pinned", () => {
    expect(Object.keys(PROBLEM_CODES).sort()).toEqual(
      ["CONFLICT", "DEPENDENCY_UNAVAILABLE", "FORBIDDEN", "INTERNAL_ERROR", "NOT_FOUND", "RATE_LIMITED", "UNAUTHENTICATED", "VALIDATION_FAILED"],
    );
  });
});
