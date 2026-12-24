/**
 * Keyboard and async-status accessibility rules (#1246), as pure functions so
 * any UI layer can reuse and test them without a DOM.
 *
 * Paths:
 *  - normal: `pending` -> polite live-region message "Saving...", `success` ->
 *    polite confirmation; the control stays focusable and not `aria-busy` after.
 *  - failure: `error` -> assertive (role="alert") message so screen readers
 *    interrupt, and focus moves to the retry control.
 *  - retry: `retrying` announces the attempt number; `isActivationKey` lets
 *    Enter and Space trigger the retry control, never Space on text inputs.
 *  - authorization: `unauthorized` announces that sign-in is required and
 *    never reveals the action's details; the action control is disabled with
 *    `aria-disabled` (kept focusable so keyboard users can discover why).
 *
 * Edge cases and recovery: repeated identical announcements are suppressed
 * (screen readers ignore unchanged live regions), and a late `success` after
 * `unauthorized` is ignored so a stale response cannot unlock the control.
 */
export type AsyncStatus = "idle" | "pending" | "success" | "error" | "retrying" | "unauthorized";

export interface StatusAnnouncement {
  /** Message for the live region; empty means announce nothing. */
  message: string;
  role: "status" | "alert";
  ariaLive: "polite" | "assertive" | "off";
  ariaBusy: boolean;
  /** aria-disabled for the action control (never the `disabled` attribute, which drops focus). */
  controlAriaDisabled: boolean;
  /** Where focus should go, if it should move at all. */
  focusTarget: "retry" | "signIn" | null;
}

export function describeStatus(status: AsyncStatus, ctx: { label: string; attempt?: number }): StatusAnnouncement {
  const base = { role: "status", ariaLive: "polite", ariaBusy: false, controlAriaDisabled: false, focusTarget: null } as const;
  switch (status) {
    case "pending":
      return { ...base, message: `${ctx.label}...`, ariaBusy: true, controlAriaDisabled: true };
    case "retrying":
      return { ...base, message: `${ctx.label} failed. Retrying, attempt ${Math.max(2, ctx.attempt ?? 2)}...`, ariaBusy: true, controlAriaDisabled: true };
    case "success":
      return { ...base, message: `${ctx.label} complete.` };
    case "error":
      return { ...base, role: "alert", ariaLive: "assertive", message: `${ctx.label} failed. Activate Retry to try again.`, focusTarget: "retry" };
    case "unauthorized":
      return { ...base, role: "alert", ariaLive: "assertive", message: "Sign in to continue.", controlAriaDisabled: true, focusTarget: "signIn" };
    default:
      return { ...base, ariaLive: "off", message: "" };
  }
}

/** Next status after a transition; a stale `success` cannot override `unauthorized`. */
export function nextStatus(current: AsyncStatus, incoming: AsyncStatus): AsyncStatus {
  if (current === "unauthorized" && incoming === "success") return current;
  return incoming;
}

/** Suppresses an announcement identical to the previous one. */
export function dedupeAnnouncement(previous: string, next: StatusAnnouncement): StatusAnnouncement {
  return next.message === previous ? { ...next, message: "" } : next;
}

/** Enter and Space activate buttons; Space inside a text field must type a space instead. */
export function isActivationKey(key: string, target: { tagName: string; type?: string }): boolean {
  const tag = target.tagName.toUpperCase();
  if (key === "Enter") return tag !== "TEXTAREA";
  if (key === " " || key === "Spacebar") {
    if (tag === "TEXTAREA" || tag === "SELECT") return false;
    return tag !== "INPUT" || ["button", "submit", "checkbox", "radio"].includes((target.type ?? "text").toLowerCase());
  }
  return false;
}
