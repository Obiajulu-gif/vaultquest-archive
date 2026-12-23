import { describe, expect, it } from "vitest";
import {
  RateLimitAuthorizationError,
  RateLimitConfigError,
  RateLimitTelemetry,
  type RateLimitTelemetryEvent,
} from "@/lib/rate-limit-telemetry";

function setup(overrides: Partial<ConstructorParameters<typeof RateLimitTelemetry>[1]> = {}) {
  let t = 1_000_000;
  const events: RateLimitTelemetryEvent[] = [];
  const rl = new RateLimitTelemetry(
    "POST /api/deposits",
    { limit: 5, windowMs: 10_000, abuse: { blockAfterBreaches: 2, breachWindowMs: 60_000, blockDurationMs: 30_000 }, ...overrides },
    { now: () => t, sink: (e) => void events.push(e) },
  );
  return { rl, events, advance: (ms: number) => (t += ms), now: () => t };
}

const user = { id: "u1", role: "USER" as const };
const admin = { id: "a1", role: "ADMIN" as const };
const operator = { id: "o1", role: "OPERATOR" as const };
const system = { id: "sys", role: "SYSTEM" as const };

describe("RateLimitTelemetry (#1279)", () => {
  it("normal path: allows under the limit, warns near it, and emits a decision per request", () => {
    const { rl, events } = setup();
    const outcomes = Array.from({ length: 5 }, () => rl.hit("u1", user).outcome);
    expect(outcomes).toEqual(["ok", "ok", "ok", "warn", "warn"]);
    expect(events.filter((e) => e.type === "rate_limit.decision")).toHaveLength(5);
    expect(events[4]).toMatchObject({ route: "POST /api/deposits", subject: "u1", count: 5, limit: 5, actorId: "u1" });
  });

  it("failure path: throttles over the limit with Retry-After and zero remaining", () => {
    const { rl, advance } = setup();
    for (let i = 0; i < 5; i++) {
      rl.hit("u1", user);
      advance(1000);
    }
    const d = rl.hit("u1", user);
    expect(d.allowed).toBe(false);
    expect(d.outcome).toBe("throttled");
    // Oldest hit was 5s ago in a 10s window.
    expect(d.retryAfterSeconds).toBe(5);
    expect(d.headers).toEqual({ "RateLimit-Limit": "5", "RateLimit-Remaining": "0", "Retry-After": "5" });
  });

  it("retry path: a client that honours Retry-After is allowed again and is not escalated", () => {
    const { rl, advance } = setup();
    for (let i = 0; i < 5; i++) rl.hit("u1", user);
    const throttled = rl.hit("u1", user);
    // Rapid retries inside the same window count as one breach, not many.
    rl.hit("u1", user);
    rl.hit("u1", user);
    advance(throttled.retryAfterSeconds * 1000);
    const retry = rl.hit("u1", user);
    expect(retry.allowed).toBe(true);
    expect(rl.snapshot(operator)[0]).toMatchObject({ breaches: 1, blockedUntil: null });
  });

  it("abuse threshold: repeated breaches across windows escalate to a block that expires", () => {
    const { rl, events, advance, now } = setup();
    const burst = () => {
      let last;
      for (let i = 0; i < 7; i++) last = rl.hit("bot", user);
      return last!;
    };
    expect(burst().outcome).toBe("throttled");
    advance(10_000);
    const blocked = burst();
    expect(blocked.outcome).toBe("blocked");
    expect(blocked.retryAfterSeconds).toBe(30);
    expect(events.filter((e) => e.type === "rate_limit.blocked")).toEqual([
      expect.objectContaining({ subject: "bot", breaches: 2 }),
    ]);

    // Blocked even after the rate window resets.
    advance(10_000);
    expect(rl.hit("bot", user).outcome).toBe("blocked");
    expect(rl.snapshot(operator)[0].blockedUntil).toBeGreaterThan(now());

    advance(20_000);
    const after = rl.hit("bot", user);
    expect(after.allowed).toBe(true);
    expect(events.some((e) => e.type === "rate_limit.unblocked" && e.subject === "bot")).toBe(true);
  });

  it("subjects are isolated: one abuser does not affect another caller", () => {
    const { rl } = setup();
    for (let i = 0; i < 10; i++) rl.hit("bot", user);
    expect(rl.hit("good", { id: "good", role: "USER" }).outcome).toBe("ok");
  });

  it("authorization: SYSTEM is exempt but still recorded; exemptions are configurable", () => {
    const { rl, events } = setup();
    for (let i = 0; i < 20; i++) expect(rl.hit("cron", system).outcome).toBe("exempt");
    expect(events.at(-1)).toMatchObject({ outcome: "exempt", count: 20 });

    const { rl: strict } = setup({ exemptRoles: [] });
    for (let i = 0; i < 5; i++) strict.hit("cron", system);
    expect(strict.hit("cron", system).outcome).toBe("throttled");
  });

  it("authorization: only admins can lift a block; only operators+ can read telemetry", () => {
    const s = setup();
    for (let i = 0; i < 7; i++) s.rl.hit("bot", user);
    s.advance(10_000);
    for (let i = 0; i < 7; i++) s.rl.hit("bot", user);
    expect(s.rl.hit("bot", user).outcome).toBe("blocked");

    expect(() => s.rl.unblock("bot", operator)).toThrow(RateLimitAuthorizationError);
    expect(() => s.rl.unblock("bot", user)).toThrow(RateLimitAuthorizationError);
    expect(s.rl.hit("bot", user).outcome).toBe("blocked");

    s.rl.unblock("bot", admin);
    expect(s.rl.hit("bot", user).outcome).toBe("ok");
    expect(s.events.some((e) => e.type === "rate_limit.unblocked" && e.detail === "manual" && e.actorId === "a1")).toBe(true);

    expect(() => s.rl.snapshot(user)).toThrow(RateLimitAuthorizationError);
    expect(s.rl.snapshot(admin).map((r) => r.subject)).toEqual(["bot"]);
  });

  it("failure path: a throwing or rejecting telemetry sink never changes the decision", async () => {
    let calls = 0;
    const syncBad = new RateLimitTelemetry("r", { limit: 1, windowMs: 1000 }, {
      sink: () => {
        calls += 1;
        throw new Error("collector down");
      },
    });
    expect(syncBad.hit("s").allowed).toBe(true);
    expect(syncBad.hit("s").allowed).toBe(false);
    expect(syncBad.droppedEvents).toBe(calls);

    const asyncBad = new RateLimitTelemetry("r", { limit: 1, windowMs: 1000 }, {
      sink: async () => {
        throw new Error("collector down");
      },
    });
    expect(asyncBad.hit("s").allowed).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(asyncBad.droppedEvents).toBe(1);
  });

  it("rejects invalid configuration and empty subjects", () => {
    expect(() => new RateLimitTelemetry("r", { limit: 0, windowMs: 1000 })).toThrow(RateLimitConfigError);
    expect(() => new RateLimitTelemetry("r", { limit: 1, windowMs: 10 })).toThrow(RateLimitConfigError);
    expect(() => new RateLimitTelemetry("r", { limit: 1, windowMs: 1000, warnRatio: 2 })).toThrow(RateLimitConfigError);
    expect(
      () => new RateLimitTelemetry("r", { limit: 1, windowMs: 10_000, abuse: { breachWindowMs: 5000 } }),
    ).toThrow(RateLimitConfigError);
    expect(() => new RateLimitTelemetry("", { limit: 1, windowMs: 1000 })).toThrow(RateLimitConfigError);
    expect(() => new RateLimitTelemetry("r", { limit: 1, windowMs: 1000 }).hit("")).toThrow(RateLimitConfigError);
  });
});
