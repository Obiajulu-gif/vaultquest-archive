import Fastify from "fastify";
import { describe, it, expect, beforeEach } from "vitest";
import { permissionPreviewRoutes } from "../permissionPreview.js";
import { ROLE_PERMISSIONS } from "../../../../lib/rbac.js";

describe("Permission Preview Routes", () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify();
    const mockGuard = async (req: any, reply: any) => {
      const authHeader = req.headers.authorization;
      if (!authHeader) {
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (authHeader === "Bearer maintainer-token") {
        req.principal = { role: "maintainer" };
      } else {
        req.principal = { role: "user" };
      }
    };

    const currentPolicy = () => ({
      version: 1,
      roles: Object.fromEntries(Object.entries(ROLE_PERMISSIONS).map(([role, perms]) => [role, [...perms]])),
    });

    await app.register(permissionPreviewRoutes(mockGuard, currentPolicy));
    await app.ready();
  });

  it("should allow normal preview generation for maintainers", async () => {
    const proposedPolicy = {
      version: 2,
      roles: {
        user: ["own.data.read"],
        maintainer: ["own.data.read", "admin.audit.read"],
        service: [],
      },
    };

    const response = await app.inject({
      method: "POST",
      url: "/admin/permissions/preview",
      headers: { authorization: "Bearer maintainer-token" },
      payload: {
        baseVersion: 1,
        proposedPolicy,
      },
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload);
    expect(body.currentVersion).toBe(1);
    expect(body.proposedVersion).toBe(2);
  });

  it("should return 401 when unauthenticated", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/permissions/preview",
      payload: {
        baseVersion: 1,
        proposedPolicy: { version: 2, roles: { user: [] } },
      },
    });

    expect(response.statusCode).toBe(401);
  });

  it("should return 403 when user lacks maintainer role", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/admin/permissions/preview",
      headers: { authorization: "Bearer user-token" },
      payload: {
        baseVersion: 1,
        proposedPolicy: { version: 2, roles: { user: [] } },
      },
    });

    expect(response.statusCode).toBe(403);
  });

  it("should handle failure path with stale base version (409)", async () => {
    const proposedPolicy = {
      version: 5,
      roles: {
        user: ["own.data.read"],
        maintainer: ["own.data.read"],
        service: [],
      },
    };

    const response = await app.inject({
      method: "POST",
      url: "/admin/permissions/preview",
      headers: { authorization: "Bearer maintainer-token" },
      payload: {
        baseVersion: 99,
        proposedPolicy,
      },
    });

    expect(response.statusCode).toBe(409);
    const body = JSON.parse(response.payload);
    expect(body.error).toBe("stale_policy");
  });

  it("should support retry path with fresh baseline", async () => {
    const proposedPolicy = {
      version: 2,
      roles: {
        user: ["own.data.read"],
        maintainer: ["own.data.read"],
        service: [],
      },
    };

    // First try with stale version
    await app.inject({
      method: "POST",
      url: "/admin/permissions/preview",
      headers: { authorization: "Bearer maintainer-token" },
      payload: { baseVersion: 99, proposedPolicy },
    });

    // Retry with correct baseVersion
    const retryResponse = await app.inject({
      method: "POST",
      url: "/admin/permissions/preview",
      headers: { authorization: "Bearer maintainer-token" },
      payload: { baseVersion: 1, proposedPolicy },
    });

    expect(retryResponse.statusCode).toBe(200);
  });
});
