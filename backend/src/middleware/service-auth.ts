import type { FastifyReply, FastifyRequest } from "fastify";
import { AppError } from "../errors.js";
import { KEY_ROTATION_HEADER, matchKey, toKeyRing, type KeyRing } from "../services/keyRotation.js";

/**
 * Fastify preHandler that enforces the shared-secret guard on internal,
 * service-to-service endpoints (e.g. POST /internal/reconcile).
 *
 * The secret is compared in constant time (issue #584) so a mismatch can't
 * be distinguished from a match by response latency.
 *
 * #1277: accepts either the legacy single secret or a KeyRing with a
 * previous secret that stays valid until its `expiresAt` (overlapping
 * rotation). Requests that use the previous secret are tagged with an
 * `X-Key-Rotation: previous-key` response header.
 */
export function requireServiceAuth(expectedSecret: string | KeyRing) {
  const ring = toKeyRing(expectedSecret);
  return async function (req: FastifyRequest, reply?: FastifyReply): Promise<void> {
    const provided = req.headers["x-internal-secret"];
    const match = matchKey(ring, typeof provided === "string" ? provided : undefined);
    if (!match.ok) throw AppError.unauthorized();
    if (match.role === "previous") reply?.header(KEY_ROTATION_HEADER, "previous-key");
  };
}
