import type { FastifyPluginAsync } from "fastify";
import fp from "fastify-plugin";
import { randomUUID } from "node:crypto";
import { bindCorrelation } from "../services/telemetry.js";

declare module "fastify" {
  interface FastifyRequest {
    correlationId: string;
  }
}

const plugin: FastifyPluginAsync = async (app) => {
  app.addHook("onRequest", async (req, reply) => {
    const incoming = req.headers["correlation-id"];
    // Accept only bounded opaque tokens so arbitrary request input cannot
    // become an unbounded log field; generate a safe ID for anything else.
    const id = typeof incoming === "string" && /^[A-Za-z0-9._:-]{1,96}$/.test(incoming)
      ? incoming
      : randomUUID();
    req.correlationId = id;
    bindCorrelation(id);
    reply.header("Correlation-Id", id);
    req.log = req.log.child({ correlation_id: id });
  });

  // Ensure correlation ID is propagated to all responses via X-Correlation-Id header.
  // #1275: async hooks receive the payload as their third argument and must
  // return it. Calling it as a `done` callback threw a TypeError inside
  // onSend, which made Fastify replace every structured (problem-details)
  // body with its generic `{ statusCode, error, message }` fallback.
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.correlationId) {
      reply.header("X-Correlation-Id", req.correlationId);
    }
    return payload;
  });
};

export default fp(plugin, { name: "correlation" });
