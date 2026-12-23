/**
 * Dependency-aware public health per feature (#1229).
 *
 * `PublicStatusService` reports one overall status. This module answers the
 * narrower public question "can I deposit / withdraw / claim / view right now?"
 * from the internal dependency states, without ever exposing a dependency name.
 *
 * Each feature lists the dependencies it needs:
 *  - `hard`: if one is `unavailable` the feature is `unavailable`.
 *  - `soft`: if one is `degraded`/`unavailable` the feature is `degraded`.
 * A `hard` dependency that is merely `degraded` also degrades the feature.
 *
 * Paths:
 *  - normal: all dependencies healthy -> every feature `operational`.
 *  - failure: a hard dependency down -> that feature `unavailable`.
 *  - retry: `retryAfterSeconds` is set only while something is impaired, so
 *    clients know when polling again is useful; it is absent when healthy.
 *  - authorization: the output is a fixed public shape (feature -> status);
 *    dependency names, reasons and latencies never leave this function.
 *
 * Edge cases and recovery:
 *  - A missing dependency entry is treated as `unavailable`, so a monitoring gap
 *    fails safe instead of reporting a false "operational".
 *  - There is no state to clear: the result is recomputed from the dependency
 *    states each call, so it recovers as soon as they do.
 */
import type { DependencyHealthStatus, DependencyName, DependencyState } from "./degradedModeService.js";

export type FeatureName = "deposits" | "withdrawals" | "claims" | "views";
export type FeatureStatus = "operational" | "degraded" | "unavailable";

interface FeatureNeeds {
  hard: DependencyName[];
  soft: DependencyName[];
}

export const FEATURE_DEPENDENCIES: Record<FeatureName, FeatureNeeds> = {
  deposits: { hard: ["database", "soroban_rpc"], soft: ["indexer"] },
  withdrawals: { hard: ["database", "soroban_rpc"], soft: ["indexer"] },
  claims: { hard: ["database", "soroban_rpc"], soft: ["indexer", "redis_cache"] },
  views: { hard: ["database"], soft: ["redis_cache", "indexer"] },
};

export interface PublicFeatureHealth {
  features: Record<FeatureName, FeatureStatus>;
  overall: FeatureStatus;
  retryAfterSeconds?: number;
}

const RANK: Record<FeatureStatus, number> = { operational: 0, degraded: 1, unavailable: 2 };

function statusOf(
  deps: Partial<Record<DependencyName, Pick<DependencyState, "status">>>,
  name: DependencyName,
): DependencyHealthStatus {
  return deps[name]?.status ?? "unavailable";
}

export function derivePublicFeatureHealth(
  deps: Partial<Record<DependencyName, Pick<DependencyState, "status">>>,
  opts: { retryAfterSeconds?: number } = {},
): PublicFeatureHealth {
  const features = {} as Record<FeatureName, FeatureStatus>;
  for (const [feature, needs] of Object.entries(FEATURE_DEPENDENCIES) as [FeatureName, FeatureNeeds][]) {
    let status: FeatureStatus = "operational";
    for (const dep of needs.hard) {
      const s = statusOf(deps, dep);
      if (s === "unavailable") status = "unavailable";
      else if (s === "degraded" && RANK[status] < RANK.degraded) status = "degraded";
    }
    for (const dep of needs.soft) {
      if (statusOf(deps, dep) !== "healthy" && RANK[status] < RANK.degraded) status = "degraded";
    }
    features[feature] = status;
  }
  const overall = Object.values(features).reduce<FeatureStatus>(
    (worst, s) => (RANK[s] > RANK[worst] ? s : worst),
    "operational",
  );
  return {
    features,
    overall,
    ...(overall !== "operational" ? { retryAfterSeconds: opts.retryAfterSeconds ?? 30 } : {}),
  };
}
