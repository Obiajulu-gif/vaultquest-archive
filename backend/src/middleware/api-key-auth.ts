import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../errors.js";
import { KEY_ROTATION_HEADER, matchKey, toKeyRing, type KeyRing } from "../services/keyRotation.js";

/**
 * Fastify preHandler that enforces API key authentication for external-service
 * endpoints (issue #273).
 *
 * The key is read from the `X-Api-Key` request header and compared in constant
 * time (issue #584) to prevent timing-based side-channel attacks.
 *
 * Usage:
 *   const guard = requireApiKey("my-secret-key");
 *   app.get("/api/metrics", { preHandler: guard }, handler);
 *
 * When `expectedKey` is `undefined` (API_KEY env var not set) the guard is a
 * no-op, which allows local development without configuration overhead.
 *
 * #1277: `expectedKey` may also be a KeyRing (see services/keyRotation.ts),
 * so `API_KEY_PREVIOUS` keeps working until `API_KEY_PREVIOUS_EXPIRES_AT`.
 * Callers still on the previous key get an `X-Key-Rotation: previous-key`
 * response header telling them to migrate.
 */
export function requireApiKey(expectedKey: string | KeyRing | undefined) {
  const ring = expectedKey === undefined ? undefined : toKeyRing(expectedKey);
  return async function apiKeyGuard(req: FastifyRequest, reply?: FastifyReply): Promise<void> {
    // Guard is disabled when no key is configured (local dev / test).
    if (ring === undefined) return;

    const provided = req.headers["x-api-key"];
    const key = Array.isArray(provided) ? provided[0] : provided;

    // Constant-time comparison against every configured key.
    const match = matchKey(ring, key);
    if (!match.ok) throw AppError.unauthorized();
    if (match.role === "previous") reply?.header(KEY_ROTATION_HEADER, "previous-key");
  };
}
