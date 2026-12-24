/**
 * Reward-claim HTTP routes (#1317).
 *
 * Every mutating endpoint here requires an `Idempotency-Key` header (UUID).
 * The key is scoped to `operationType: "action"` in the IdempotencyService,
 * which de-duplicates retries — identical keys within their TTL window return
 * the cached outcome rather than re-executing the grant.
 *
 * The claim flow is:
 *
 *   POST /claims/:questId
 *     → validates Idempotency-Key header
 *     → delegates to QuestService.evaluateWallet (re-entrant; the grant
 *       insert is idempotent via rewardGrantIdempotencyKey + unique constraint)
 *     → stores the outcome keyed by the client-supplied Idempotency-Key so
 *       duplicate HTTP retries receive the identical response body
 *
 *   GET /claims
 *     → returns the caller's current quest progress and pending/granted
 *       reward status (read-only; no Idempotency-Key required)
 *
 * Concurrency note: `QuestService.evaluateWallet` already serialises
 * concurrent workers via an optimistic compare-and-swap (#508).  The
 * idempotency layer here adds a second, HTTP-level guard so a flaky client
 * can safely retry without fear of double-granting — `IdempotencyService`
 * returns `wasDuplicate: true` and the original response body for any retry
 * that arrives while the first request is still in-flight (status "pending")
 * or has already completed (status "completed"/"failed").
 */

import type { FastifyPluginAsync, preHandlerHookHandler } from "fastify";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { QuestService } from "../services/questService.js";
import type { IdempotencyService } from "../services/idempotencyService.js";
import { ok } from "../responses.js";
import { AppError } from "../errors.js";

/** UUID v4 format used for all idempotency keys on this service. */
const idempotencyKeySchema = z
  .string()
  .uuid({ message: "Idempotency-Key must be a UUID" });

function requireIdempotencyKey(
  raw: string | string[] | undefined
): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const parsed = idempotencyKeySchema.safeParse(value);
  if (!parsed.success) {
    throw AppError.badRequest(
      "MISSING_IDEMPOTENCY_KEY",
      "Idempotency-Key header is required and must be a UUID"
    );
  }
  return parsed.data;
}

export const claimsRoutes = (
  questSvc: QuestService,
  idempotencySvc: IdempotencyService,
  prisma: PrismaClient,
  requireAuth: preHandlerHookHandler
): FastifyPluginAsync =>
  async (app) => {
    /**
     * GET /claims
     *
     * Returns the authenticated wallet's current quest progress and reward-grant
     * status.  No side effects; no Idempotency-Key required.
     */
    app.get("/claims", { preHandler: [requireAuth] }, async (req) => {
      const walletAddress = (req as any).walletAddress as string;
      const progress = await questSvc.evaluateWallet(walletAddress);
      return ok({ quests: progress });
    });

    /**
     * POST /claims/:questId
     *
     * Trigger a reward-claim evaluation for one specific quest.  Returns the
     * resulting quest progress entry and the reward-grant status.
     *
     * Requires `Idempotency-Key: <UUID>` header.  Retries with the same key
     * within the default 24-hour TTL receive the original response body and
     * do not re-execute the grant.
     */
    app.post<{ Params: { questId: string } }>(
      "/claims/:questId",
      { preHandler: [requireAuth] },
      async (req, reply) => {
        const idempotencyKey = requireIdempotencyKey(
          req.headers["idempotency-key"]
        );
        const walletAddress = (req as any).walletAddress as string;
        const { questId } = req.params;

        const result = await idempotencySvc.executeWithIdempotency(
          {
            key: `claim:${idempotencyKey}`,
            operationType: "action",
            walletAddress,
          },
          async () => {
            const allProgress = await questSvc.evaluateWallet(walletAddress);
            const questProgress = allProgress.find((p) => p.questId === questId);

            if (!questProgress) {
              throw AppError.notFound(`Quest '${questId}' not found`);
            }

            // Retrieve the most recent reward grant for this quest if one exists.
            const grant = await prisma.rewardGrant.findFirst({
              where: { walletAddress, questId },
              orderBy: { createdAt: "desc" },
            });

            return {
              quest: questProgress,
              grant: grant
                ? {
                    id: grant.id,
                    status: grant.status,
                    createdAt: grant.createdAt,
                  }
                : null,
            };
          }
        );

        if (result.wasDuplicate) {
          reply.header("Idempotency-Result", "duplicate");
        }

        return ok(result.data);
      }
    );
  };
