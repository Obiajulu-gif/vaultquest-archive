/**
 * Explainable wallet-level risk scoring (#1248).
 *
 * `assessActionRisk` scores one action and lists its factors. This rolls the
 * actions of a wallet up into one score and says *why*: the contribution of
 * each factor code across actions, ranked, plus a plain-language summary.
 *
 * Paths:
 *  - normal: the wallet score is the highest action score (one bad action is
 *    not diluted by many good ones) plus a small breadth bonus per extra
 *    action that needs review, capped at 100.
 *  - failure: an action that cannot be scored (unknown type) is skipped and
 *    counted in `unscored`, never silently treated as safe or zero.
 *  - retry: pure and deterministic; the same actions always give the same
 *    ordered explanation.
 *  - authorization: `visibleExplanation` shows the full factor list to
 *    admin/maintainer roles only; others see the level and summary, without
 *    action ids or the authorization-denial detail.
 *
 * Edge cases and recovery: no actions -> score 0 / "low". Output keeps the
 * existing `ActionRiskAssessment` shape per action, so current consumers are
 * unaffected. Nothing is persisted; to roll back, stop calling this module.
 */
import { assessActionRisk, type ActionRiskAssessment, type ActionRiskLevel } from "./actionRiskScoring.js";
import type { ActionRecord } from "../types.js";

type ScorableAction = Pick<ActionRecord, "id" | "actionType" | "status" | "retryCount" | "errorCode">;

export interface FactorContribution {
  code: string;
  occurrences: number;
  totalPoints: number;
  explanation: string;
}

export interface WalletRiskExplanation {
  score: number;
  level: ActionRiskLevel;
  requiresReview: boolean;
  actionsScored: number;
  unscored: number;
  reviewActionIds: string[];
  contributions: FactorContribution[];
  summary: string;
}

const BREADTH_BONUS = 5;

function levelFor(score: number): ActionRiskLevel {
  return score >= 75 ? "critical" : score >= 50 ? "high" : score >= 25 ? "elevated" : "low";
}

export function explainWalletRisk(actions: ScorableAction[]): WalletRiskExplanation {
  const assessed: Array<{ id: string; a: ActionRiskAssessment }> = [];
  let unscored = 0;
  for (const action of actions) {
    try {
      assessed.push({ id: action.id, a: assessActionRisk(action) });
    } catch {
      unscored++;
    }
  }

  const byCode = new Map<string, FactorContribution>();
  for (const { a } of assessed) {
    for (const f of a.factors) {
      const cur = byCode.get(f.code) ?? { code: f.code, occurrences: 0, totalPoints: 0, explanation: f.explanation };
      cur.occurrences += 1;
      cur.totalPoints += f.points;
      byCode.set(f.code, cur);
    }
  }
  const contributions = [...byCode.values()].sort((x, y) => y.totalPoints - x.totalPoints || x.code.localeCompare(y.code));

  const reviewActionIds = assessed.filter(({ a }) => a.requiresReview).map(({ id }) => id).sort();
  const max = assessed.reduce((m, { a }) => Math.max(m, a.score), 0);
  const breadth = Math.max(0, reviewActionIds.length - 1) * BREADTH_BONUS;
  const score = Math.min(100, max + breadth);
  const level = levelFor(score);

  const top = contributions[0];
  const summary =
    assessed.length === 0
      ? "No scored actions."
      : `${level} risk (${score}/100) from ${assessed.length} action${assessed.length === 1 ? "" : "s"}` +
        (top ? `; largest factor: ${top.code} (${top.totalPoints} points).` : ".") +
        (unscored > 0 ? ` ${unscored} action${unscored === 1 ? "" : "s"} could not be scored.` : "");

  return { score, level, requiresReview: score >= 50, actionsScored: assessed.length, unscored, reviewActionIds, contributions, summary };
}

const FULL_DETAIL_ROLES = new Set(["admin", "maintainer"]);

/** Role-aware view: only admin/maintainer see action ids and every factor. */
export function visibleExplanation(
  e: WalletRiskExplanation,
  role: string,
): Pick<WalletRiskExplanation, "score" | "level" | "requiresReview" | "summary"> & Partial<WalletRiskExplanation> {
  if (FULL_DETAIL_ROLES.has(role)) return e;
  return { score: e.score, level: e.level, requiresReview: e.requiresReview, summary: e.summary };
}
