import { describe, expect, it } from "vitest";
import {
  InMemoryReplayStore,
  SignedWebhookVerifier,
  parseSignatureHeader,
  signWebhook,
} from "@/lib/signed-webhook";

const SECRET = "whsec_current_0123456789";
const OLD_SECRET = "whsec_previous_0123456789";
const NOW_MS = 1_766_000_000_000;
const nowSec = Math.floor(NOW_MS / 1000);

function setup(opts: Partial<ConstructorParameters<typeof SignedWebhookVerifier>[0]> = {}) {
  let t = NOW_MS;
  const handled: unknown[] = [];
  const v = new SignedWebhookVerifier({ secrets: [SECRET], now: () => t, ...opts });
  return {
    v,
    handled,
    handler: async (b: unknown) => void handled.push(b),
    advance: (ms: number) => (t += ms),
  };
}

const body = (id = "evt_1") => JSON.stringify({ id, type: "deposit.confirmed", data: { amount: "10" } });

describe("SignedWebhookVerifier (#1280)", () => {
  it("normal path: accepts a correctly signed, fresh event exactly once", async () => {
    const { v, handled, handler } = setup();
    const raw = body();
    const r = await v.handle(raw, signWebhook(raw, SECRET, nowSec), handler);
    expect(r).toMatchObject({ status: "accepted", httpStatus: 200, eventId: "evt_1" });
    expect(handled).toEqual([JSON.parse(raw)]);
  });

  it("replay: the same signed request is acknowledged as duplicate without re-running the handler", async () => {
    const { v, handled, handler } = setup();
    const raw = body();
    const header = signWebhook(raw, SECRET, nowSec);
    await v.handle(raw, header, handler);
    const replay = await v.handle(raw, header, handler);
    expect(replay).toMatchObject({ status: "duplicate", httpStatus: 200 });
    expect(handled).toHaveLength(1);
  });

  it("retry path: a sender retry with a new timestamp and signature is still a duplicate", async () => {
    const { v, handled, handler, advance } = setup();
    const raw = body();
    await v.handle(raw, signWebhook(raw, SECRET, nowSec), handler);
    advance(60_000);
    const retry = await v.handle(raw, signWebhook(raw, SECRET, nowSec + 60), handler);
    expect(retry.status).toBe("duplicate");
    expect(handled).toHaveLength(1);
  });

  it("retry path: if the handler fails, the reservation is released so the retry is processed", async () => {
    const { v, handled, handler } = setup();
    const raw = body();
    const header = signWebhook(raw, SECRET, nowSec);
    const failed = await v.handle(raw, header, async () => {
      throw new Error("db unavailable");
    });
    expect(failed).toMatchObject({ status: "handler_failed", httpStatus: 500, message: "db unavailable" });
    const retry = await v.handle(raw, header, handler);
    expect(retry.status).toBe("accepted");
    expect(handled).toHaveLength(1);
  });

  it("failure path: rejects timestamps outside the tolerance window, past and future", async () => {
    const { v, handler } = setup({ toleranceSeconds: 300 });
    const raw = body();
    expect((await v.handle(raw, signWebhook(raw, SECRET, nowSec - 301), handler)).status).toBe(
      "timestamp_outside_tolerance",
    );
    expect((await v.handle(raw, signWebhook(raw, SECRET, nowSec + 301), handler)).status).toBe(
      "timestamp_outside_tolerance",
    );
    expect((await v.handle(raw, signWebhook(raw, SECRET, nowSec - 300), handler)).status).toBe("accepted");
  });

  it("failure path: an old captured request cannot be replayed after the store forgets it", async () => {
    const { v, handler, advance } = setup({ toleranceSeconds: 60 });
    const raw = body();
    const header = signWebhook(raw, SECRET, nowSec);
    await v.handle(raw, header, handler);
    // Past the replay TTL (2x tolerance) the id is gone, but the timestamp check now rejects it.
    advance(121_000);
    expect((await v.handle(raw, header, handler)).status).toBe("timestamp_outside_tolerance");
  });

  it("authorization: rejects a wrong secret, a tampered body, and a moved timestamp", async () => {
    const { v, handled, handler } = setup();
    const raw = body();
    expect((await v.handle(raw, signWebhook(raw, "whsec_attacker_0123456789", nowSec), handler)).status).toBe(
      "invalid_signature",
    );
    const header = signWebhook(raw, SECRET, nowSec - 1000);
    const tampered = raw.replace('"10"', '"10000"');
    expect((await v.handle(tampered, signWebhook(raw, SECRET, nowSec), handler)).httpStatus).toBe(401);
    // Re-using a stale signature with a fresh t= fails because t is signed.
    const moved = header.replace(`t=${nowSec - 1000}`, `t=${nowSec}`);
    expect((await v.handle(raw, moved, handler)).status).toBe("invalid_signature");
    expect(handled).toHaveLength(0);
  });

  it("authorization: signature is checked before the timestamp, so bad signatures leak no skew info", async () => {
    const { v, handler } = setup();
    const raw = body();
    const r = await v.handle(raw, signWebhook(raw, "whsec_attacker_0123456789", nowSec - 10_000), handler);
    expect(r.status).toBe("invalid_signature");
  });

  it("rotation: accepts any configured secret and any of several v1 signatures", async () => {
    const { v, handler } = setup({ secrets: [SECRET, OLD_SECRET] });
    const a = body("evt_a");
    expect((await v.handle(a, signWebhook(a, OLD_SECRET, nowSec), handler)).status).toBe("accepted");

    const { v: v2, handler: h2 } = setup({ secrets: [SECRET] });
    const b = body("evt_b");
    const oldSig = signWebhook(b, OLD_SECRET, nowSec).split("v1=")[1];
    const newSig = signWebhook(b, SECRET, nowSec).split("v1=")[1];
    expect((await v2.handle(b, `t=${nowSec},v1=${oldSig},v1=${newSig}`, h2)).status).toBe("accepted");
  });

  it("malformed input: missing header, bad header, bad JSON, missing id", async () => {
    const { v, handler } = setup();
    const raw = body();
    expect((await v.handle(raw, undefined, handler)).httpStatus).toBe(400);
    expect((await v.handle(raw, "garbage", handler)).status).toBe("malformed");
    expect((await v.handle(raw, `t=${nowSec},v1=xyz`, handler)).status).toBe("malformed");
    const notJson = "not json";
    expect((await v.handle(notJson, signWebhook(notJson, SECRET, nowSec), handler)).message).toBe(
      "Body is not valid JSON",
    );
    const noId = JSON.stringify({ type: "x" });
    expect((await v.handle(noId, signWebhook(noId, SECRET, nowSec), handler)).message).toBe(
      "Body has no usable event id",
    );
  });

  it("parseSignatureHeader ignores unknown schemes and rejects duplicate timestamps", () => {
    const sig = "a".repeat(64);
    expect(parseSignatureHeader(`t=1,v0=old,v1=${sig}`)).toEqual({ t: 1, v1: [sig] });
    expect(parseSignatureHeader(`t=1,t=2,v1=${sig}`)).toBeNull();
    expect(parseSignatureHeader(`t=1`)).toBeNull();
  });

  it("config: requires a non-trivial secret and a sane tolerance", () => {
    expect(() => new SignedWebhookVerifier({ secrets: [] })).toThrow();
    expect(() => new SignedWebhookVerifier({ secrets: ["short"] })).toThrow();
    expect(() => new SignedWebhookVerifier({ secrets: [SECRET], toleranceSeconds: 0 })).toThrow();
  });

  it("InMemoryReplayStore expires entries after their TTL", async () => {
    let t = 0;
    const store = new InMemoryReplayStore(() => t);
    expect(await store.reserve("e", 1000)).toBe(true);
    expect(await store.reserve("e", 1000)).toBe(false);
    t = 1000;
    expect(await store.reserve("e", 1000)).toBe(true);
    expect(store.size).toBe(1);
  });
});
