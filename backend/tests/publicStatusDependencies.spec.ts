import Fastify from "fastify";
import { describe, expect, it } from "vitest";
import { healthRoutes } from "../src/routes/health.js";

describe("GET /health/status public dependency details", () => {
  it("always returns structured dependency details even when unconfigured", async () => {
    const app = Fastify();
    await app.register(
      healthRoutes({
        getIndexerHealth: async () => ({
          status: "healthy",
          latest_ledger: 100,
          sync_lag: 0,
        }),
      } as never),
    );

    const res = await app.inject({ method: "GET", url: "/health/status" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.components.dependencies).toEqual({
      status: "unconfigured",
      degradedCount: 0,
      unavailableCount: 0,
      items: [],
    });
  });
});
