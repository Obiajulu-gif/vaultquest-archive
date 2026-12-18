/**
 * #1275 — structured problem-details error taxonomy, end to end.
 *
 * Regression suite for the correlation plugin's async onSend hook, which
 * called its payload argument as a `done` callback. That threw inside
 * onSend, so every response served through the real app (which registers
 * the correlation plugin) lost its structured body and fell back to Fastify's
 * generic `{ statusCode, error, message }`, i.e. no problem details at all.
 */
import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";
import correlation from "../src/middleware/correlation.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { AppError } from "../src/errors.js";
import { ERROR_CODES } from "../src/constants.js";
import { ERROR_CATALOG } from "../src/errorTaxonomy.js";
import { PROBLEM_TYPE_BASE_URI } from "../src/problemDetails.js";

const app = Fastify();
app.register(correlation);
app.setErrorHandler(errorHandler);
app.get("/ok", async () => ({ data: "ok" }));
app.get("/unauthorized", async () => { throw AppError.unauthorized(); });
app.get("/forbidden", async () => { throw AppError.forbidden("not your vault"); });
app.get("/too-large", async () => { throw AppError.payloadTooLarge("too many rows", { max: 10 }); });
app.get("/boom", async () => { throw new Error("password=hunter2 at 10.0.0.5"); });
let attempts = 0;
app.get("/flaky", async () => {
  if (attempts++ === 0) throw new AppError(ERROR_CODES.NETWORK_ERROR, 503, "rpc down");
  return { data: "recovered" };
});
afterAll(() => app.close());

describe("problem details through the correlation plugin (#1275)", () => {
  it("normal path: successful bodies and correlation headers survive onSend", async () => {
    const res = await app.inject({ url: "/ok", headers: { "correlation-id": "corr-ok-1" } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ data: "ok" });
    expect(res.headers["correlation-id"]).toBe("corr-ok-1");
    expect(res.headers["x-correlation-id"]).toBe("corr-ok-1");
  });

  it("authorization path: 401/403 carry the structured taxonomy and the correlation id", async () => {
    const u = await app.inject({ url: "/unauthorized", headers: { "correlation-id": "corr-401" } });
    expect(u.statusCode).toBe(401);
    expect(u.json()).toMatchObject({
      type: `${PROBLEM_TYPE_BASE_URI}/UNAUTHORIZED`,
      status: 401,
      code: "UNAUTHORIZED",
      category: "authorization",
      retryable: false,
      error_id: "corr-401",
      error: { code: "UNAUTHORIZED", error_id: "corr-401", status_code: 401 },
    });
    const f = await app.inject({ url: "/forbidden", headers: { accept: "application/problem+json" } });
    expect(f.statusCode).toBe(403);
    expect(f.headers["content-type"]).toContain("application/problem+json");
    expect(f.json()).toMatchObject({ code: "FORBIDDEN", category: "authorization" });
  });

  it("failure path: 5xx never leaks internals but stays structured", async () => {
    const res = await app.inject({ url: "/boom" });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain("hunter2");
    expect(res.body).not.toContain("10.0.0.5");
    expect(res.json()).toMatchObject({ code: "INTERNAL", category: "internal", retryable: true });
  });

  it("retry path: retryable errors are flagged and a retry recovers with the normal envelope", async () => {
    attempts = 0;
    const first = await app.inject({ url: "/flaky" });
    expect(first.statusCode).toBe(503);
    expect(first.json()).toMatchObject({ code: "NETWORK_ERROR", retryable: true });
    const second = await app.inject({ url: "/flaky" });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual({ data: "recovered" });
  });

  it("PAYLOAD_TOO_LARGE is part of the catalog and maps to a validation problem", async () => {
    expect(ERROR_CATALOG[ERROR_CODES.PAYLOAD_TOO_LARGE]).toMatchObject({ category: "validation", retryable: false });
    const res = await app.inject({ url: "/too-large" });
    expect(res.statusCode).toBe(413);
    expect(res.json()).toMatchObject({
      type: `${PROBLEM_TYPE_BASE_URI}/PAYLOAD_TOO_LARGE`,
      code: "PAYLOAD_TOO_LARGE",
      category: "validation",
      retryable: false,
    });
  });
});
