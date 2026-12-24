/**
 * Release window gate (#1249).
 *
 * `validateReleaseReadiness` says whether a release is ready; this gate says
 * whether it may ship now. It emits a `ReadinessCheckResult` so the result can
 * be appended to the readiness report.
 *
 * Paths:
 *  - normal: inside the allowed UTC window with no freeze -> ok.
 *  - failure: outside the window, or inside a freeze -> not ok, with a
 *    remediation naming the next opening or the freeze end.
 *  - retry: a pure function of its inputs; re-running at a later time simply
 *    re-evaluates, so a blocked release can be retried once the window opens.
 *  - authorization: an urgent fix may bypass the window or a freeze only with
 *    an incident id and a sign-off from admin/maintainer/operator. A bypass
 *    without both is refused.
 *
 * Edge cases and recovery:
 *  - Windows may wrap midnight (e.g. 22:00-04:00 UTC).
 *  - An invalid `now` or an empty/invalid window fails closed.
 *  - Recovery: wait for `nextOpenAt`, or supply the incident id and sign-off.
 */
import type { ReadinessCheckResult } from "../scripts/releaseReadiness.js";

export interface ReleaseWindow {
  /** UTC hours, 0-23. `startHour === endHour` means a closed window. */
  startHour: number;
  endHour: number;
  /** UTC weekdays allowed, 0 (Sunday) - 6. */
  days: number[];
}

export interface FreezePeriod {
  from: string;
  to: string;
  reason: string;
}

export interface ReleaseWindowInput {
  now: Date;
  window: ReleaseWindow;
  freezes?: FreezePeriod[];
  isUrgentFix?: boolean;
  incidentId?: string;
  signOff?: { maintainerId: string; role: string };
}

const BYPASS_ROLES = new Set(["admin", "maintainer", "operator"]);

function validWindow(w: ReleaseWindow): boolean {
  const hourOk = (h: number) => Number.isInteger(h) && h >= 0 && h <= 23;
  return hourOk(w.startHour) && hourOk(w.endHour) && w.startHour !== w.endHour && w.days.length > 0;
}

function hourInWindow(hour: number, w: ReleaseWindow): boolean {
  return w.startHour < w.endHour
    ? hour >= w.startHour && hour < w.endHour
    : hour >= w.startHour || hour < w.endHour;
}

/** Day the window opened for a given instant (a wrapped window after midnight belongs to the previous day). */
function windowDay(now: Date, w: ReleaseWindow): number {
  const day = now.getUTCDay();
  const wrapped = w.startHour > w.endHour && now.getUTCHours() < w.endHour;
  return wrapped ? (day + 6) % 7 : day;
}

export function nextWindowOpen(now: Date, w: ReleaseWindow): Date | null {
  if (!validWindow(w)) return null;
  for (let i = 0; i <= 7; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + i, w.startHour));
    if (d.getTime() > now.getTime() && w.days.includes(d.getUTCDay())) return d;
  }
  return null;
}

export function checkReleaseWindow(input: ReleaseWindowInput): ReadinessCheckResult {
  const base = { id: "release-window", category: "authorization" as const, name: "Release window" };
  const { now, window: w } = input;
  if (Number.isNaN(now.getTime()) || !validWindow(w)) {
    return { ...base, ok: false, detail: "release window or clock is invalid", remediation: "Fix the window config." };
  }

  const freeze = (input.freezes ?? []).find(
    (f) => now.getTime() >= Date.parse(f.from) && now.getTime() < Date.parse(f.to),
  );
  const inWindow = hourInWindow(now.getUTCHours(), w) && w.days.includes(windowDay(now, w));
  if (!freeze && inWindow) return { ...base, ok: true, detail: "inside the release window" };

  const blocker = freeze ? `change freeze: ${freeze.reason}` : "outside the release window";
  if (input.isUrgentFix) {
    const approved = !!input.incidentId?.trim() && !!input.signOff && BYPASS_ROLES.has(input.signOff.role);
    return approved
      ? { ...base, ok: true, detail: `urgent bypass of ${blocker} for incident ${input.incidentId}` }
      : {
          ...base,
          ok: false,
          detail: `${blocker}; urgent bypass refused`,
          remediation: "Provide an incident id and an admin/maintainer/operator sign-off.",
        };
  }

  const next = freeze ? new Date(Date.parse(freeze.to)) : nextWindowOpen(now, w);
  return {
    ...base,
    ok: false,
    detail: blocker,
    remediation: next ? `Retry after ${next.toISOString()}.` : "No upcoming window; fix the config.",
  };
}
