import { describe, expect, it } from "vitest";
import {
  checkReleaseWindow,
  nextWindowOpen,
  type ReleaseWindow,
} from "../src/services/releaseWindowGate.js";

// #1249 - release readiness: window and freeze gate.

const weekdays: ReleaseWindow = { startHour: 9, endHour: 17, days: [1, 2, 3, 4, 5] };
const at = (iso: string) => new Date(iso);

describe("release window gate (#1249)", () => {
  it("normal: weekday inside the window passes", () => {
    // 2026-12-16 is a Wednesday.
    expect(checkReleaseWindow({ now: at("2026-12-16T10:00:00Z"), window: weekdays }).ok).toBe(true);
  });

  it("failure: outside hours and on a weekend are blocked with a retry time", () => {
    const late = checkReleaseWindow({ now: at("2026-12-16T20:00:00Z"), window: weekdays });
    expect(late.ok).toBe(false);
    expect(late.remediation).toContain("2026-12-17T09:00:00.000Z");
    expect(checkReleaseWindow({ now: at("2026-12-19T10:00:00Z"), window: weekdays }).ok).toBe(false);
  });

  it("retry: the same release passes once the window opens", () => {
    const blocked = checkReleaseWindow({ now: at("2026-12-16T20:00:00Z"), window: weekdays });
    const next = nextWindowOpen(at("2026-12-16T20:00:00Z"), weekdays) as Date;
    expect(blocked.ok).toBe(false);
    expect(checkReleaseWindow({ now: next, window: weekdays }).ok).toBe(true);
  });

  it("failure: a freeze blocks even inside the window and names its end", () => {
    const r = checkReleaseWindow({
      now: at("2026-12-16T10:00:00Z"),
      window: weekdays,
      freezes: [{ from: "2026-12-15T00:00:00Z", to: "2026-12-18T00:00:00Z", reason: "holiday freeze" }],
    });
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("holiday freeze");
    expect(r.remediation).toContain("2026-12-18T00:00:00.000Z");
  });

  it("edge: a window that wraps midnight works on both sides", () => {
    const night: ReleaseWindow = { startHour: 22, endHour: 4, days: [3] };
    expect(checkReleaseWindow({ now: at("2026-12-16T23:00:00Z"), window: night }).ok).toBe(true);
    expect(checkReleaseWindow({ now: at("2026-12-17T02:00:00Z"), window: night }).ok).toBe(true);
    expect(checkReleaseWindow({ now: at("2026-12-17T23:00:00Z"), window: night }).ok).toBe(false);
  });

  it("edge: invalid window or clock fails closed", () => {
    expect(checkReleaseWindow({ now: at("2026-12-16T10:00:00Z"), window: { startHour: 9, endHour: 9, days: [3] } }).ok).toBe(false);
    expect(checkReleaseWindow({ now: new Date("nope"), window: weekdays }).ok).toBe(false);
  });

  it("authorization: urgent bypass needs an incident id and an authorized sign-off", () => {
    const base = { now: at("2026-12-19T10:00:00Z"), window: weekdays, isUrgentFix: true };
    expect(checkReleaseWindow(base).ok).toBe(false);
    expect(checkReleaseWindow({ ...base, incidentId: "INC-1", signOff: { maintainerId: "u", role: "viewer" } }).ok).toBe(false);
    expect(checkReleaseWindow({ ...base, incidentId: "INC-1", signOff: { maintainerId: "u", role: "maintainer" } }).ok).toBe(true);
  });
});
