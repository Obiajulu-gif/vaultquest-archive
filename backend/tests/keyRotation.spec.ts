/**
 * #1277 — key rotation with overlapping validity.
 */
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requireApiKey } from "../src/middleware/api-key-auth.js";
import { requireServiceAuth } from "../src/middleware/service-auth.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { parseEnv } from "../src/env.js";
import {
  createKeyRing,
  KEY_ROTATION_HEADER,
  keyRingFromConfig,
  KeyRotationConfigError,
  matchKey,
  MAX_OVERLAP_MS,
} from "../src/services/keyRotation.js";

const NEW = "new-api-key-0123456789abcdefghijklmn";
const OLD = "old-api-key-0123456789abcdefghijklmn";
const NOW = new Date("2026-12-18T00:00:00.000Z");
const IN_7_DAYS = new Date(NOW.getTime() + 7 * 86_400_000);

const ring = () =>
  createKeyRing({ id: "k2", secret: NEW }, [{ id: "k1", secret: OLD, expiresAt: IN_7_DAYS }], NOW);

afterEach(() => vi.useRealTimers());

describe("matchKey (#1277)", () => {
  it("normal path: current and previous keys both authenticate during the overlap", () => {
    expect(matchKey(ring(), NEW, NOW)).toEqual({ ok: true, keyId: "k2", role: "current" });
    expect(matchKey(ring(), OLD, NOW)).toEqual({ ok: true, keyId: "k1", role: "previous", expiresAt: IN_7_DAYS });
  });

  it("failure path: the previous key stops at expiresAt (exclusive); the current key keeps working", () => {
    expect(matchKey(ring(), OLD, new Date(IN_7_DAYS.getTime() - 1)).ok).toBe(true);
    expect(matchKey(ring(), OLD, IN_7_DAYS)).toEqual({ ok: false, reason: "expired" });
    expect(matchKey(ring(), NEW, new Date(IN_7_DAYS.getTime() + 1)).ok).toBe(true);
  });

  it("authorization path: unknown, empty and not-yet-valid keys are rejected", () => {
    expect(matchKey(ring(), "nope", NOW)).toEqual({ ok: false, reason: "invalid" });
    expect(matchKey(ring(), "", NOW)).toEqual({ ok: false, reason: "missing" });
    expect(matchKey(ring(), undefined, NOW)).toEqual({ ok: false, reason: "missing" });
    const staged = createKeyRing({ id: "k3", secret: NEW, notBefore: IN_7_DAYS });
    expect(matchKey(staged, NEW, NOW)).toEqual({ ok: false, reason: "not_yet_valid" });
    expect(matchKey(staged, NEW, IN_7_DAYS).ok).toBe(true);
  });

  it("rollback path: swapping keys back keeps both valid while the swap propagates", () => {
    const rolledBack = createKeyRing({ id: "k1", secret: OLD }, [{ id: "k2", secret: NEW, expiresAt: IN_7_DAYS }], NOW);
    expect(matchKey(rolledBack, OLD, NOW)).toMatchObject({ ok: true, role: "current" });
    expect(matchKey(rolledBack, NEW, NOW)).toMatchObject({ ok: true, role: "previous" });
  });

  it("rejects unsafe rotation configuration at build time", () => {
    expect(() => createKeyRing({ id: "a", secret: NEW }, [{ id: "b", secret: OLD }], NOW)).toThrow(/expiresAt/);
    expect(() => createKeyRing({ id: "a", secret: NEW }, [{ id: "b", secret: NEW, expiresAt: IN_7_DAYS }], NOW)).toThrow(/differ/);
    expect(() => createKeyRing({ id: "a", secret: NEW }, [{ id: "a", secret: OLD, expiresAt: IN_7_DAYS }], NOW)).toThrow(/duplicate/);
    expect(() =>
      createKeyRing({ id: "a", secret: NEW }, [{ id: "b", secret: OLD, expiresAt: new Date(NOW.getTime() + MAX_OVERLAP_MS + 1) }], NOW),
    ).toThrow(KeyRotationConfigError);
    expect(() => keyRingFromConfig({ name: "API_KEY", previous: OLD, previousExpiresAt: IN_7_DAYS.toISOString() })).toThrow(/without API_KEY/);
    expect(() => keyRingFromConfig({ name: "API_KEY", current: NEW, previousExpiresAt: IN_7_DAYS.toISOString() })).toThrow(/without API_KEY_PREVIOUS/);
    expect(keyRingFromConfig({ name: "API_KEY" })).toBeUndefined();
  });
});

describe("guards with a rotating keyring (#1277)", () => {
  function build(apiKey: Parameters<typeof requireApiKey>[0], internal: Parameters<typeof requireServiceAuth>[0]) {
    const app = Fastify();
    app.setErrorHandler(errorHandler);
    app.get("/api", { preHandler: requireApiKey(apiKey) }, async () => ({ ok: true }));
    app.get("/internal", { preHandler: requireServiceAuth(internal) }, async () => ({ ok: true }));
    return app;
  }

  it("accepts both keys during overlap and flags callers on the previous key", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const app = build(ring(), ring());
    const current = await app.inject({ url: "/api", headers: { "x-api-key": NEW } });
    expect(current.statusCode).toBe(200);
    expect(current.headers[KEY_ROTATION_HEADER.toLowerCase()]).toBeUndefined();

    const previous = await app.inject({ url: "/api", headers: { "x-api-key": OLD } });
    expect(previous.statusCode).toBe(200);
    expect(previous.headers[KEY_ROTATION_HEADER.toLowerCase()]).toBe("previous-key");

    const internalPrev = await app.inject({ url: "/internal", headers: { "x-internal-secret": OLD } });
    expect(internalPrev.statusCode).toBe(200);
    expect(internalPrev.headers[KEY_ROTATION_HEADER.toLowerCase()]).toBe("previous-key");

    // Retry after the window closes: the previous key is now a plain 401.
    vi.setSystemTime(IN_7_DAYS);
    const expired = await app.inject({ url: "/api", headers: { "x-api-key": OLD } });
    expect(expired.statusCode).toBe(401);
    expect(expired.json().code).toBe("UNAUTHORIZED");
    const retryWithNew = await app.inject({ url: "/api", headers: { "x-api-key": NEW } });
    expect(retryWithNew.statusCode).toBe(200);
    await app.close();
  });

  it("preserves the legacy single-string contract and the disabled-guard default", async () => {
    const app = build(NEW, NEW);
    expect((await app.inject({ url: "/api", headers: { "x-api-key": NEW } })).statusCode).toBe(200);
    expect((await app.inject({ url: "/api", headers: { "x-api-key": OLD } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/internal", headers: { "x-internal-secret": NEW } })).statusCode).toBe(200);
    await app.close();

    const open = build(undefined, NEW);
    expect((await open.inject({ url: "/api" })).statusCode).toBe(200);
    await open.close();
  });
});

describe("env validation for API_KEY rotation (#1277)", () => {
  const base = {
    DATABASE_URL: "postgres://u:p@localhost:5432/db",
    INTERNAL_SERVICE_SECRET: "a-very-long-shared-secret-value-123",
    API_KEY: NEW,
  };
  const soon = () => new Date(Date.now() + 7 * 86_400_000).toISOString();

  it("accepts a bounded previous key", () => {
    const env = parseEnv({ ...base, API_KEY_PREVIOUS: OLD, API_KEY_PREVIOUS_EXPIRES_AT: soon() });
    expect(env.API_KEY_PREVIOUS).toBe(OLD);
  });

  it("rejects an unbounded, identical or orphaned previous key", () => {
    expect(() => parseEnv({ ...base, API_KEY_PREVIOUS: OLD })).toThrow(/API_KEY_PREVIOUS/);
    expect(() => parseEnv({ ...base, API_KEY_PREVIOUS: NEW, API_KEY_PREVIOUS_EXPIRES_AT: soon() })).toThrow(/differ/);
    expect(() => parseEnv({ ...base, API_KEY_PREVIOUS_EXPIRES_AT: soon() })).toThrow(/API_KEY_PREVIOUS/);
    expect(() => parseEnv({ ...base, API_KEY_PREVIOUS: OLD, API_KEY_PREVIOUS_EXPIRES_AT: "next week" })).toThrow(/API_KEY_PREVIOUS_EXPIRES_AT/);
  });
});
