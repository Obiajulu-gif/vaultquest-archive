import { describe, expect, it } from "vitest";
import { dedupeAnnouncement, describeStatus, isActivationKey, nextStatus } from "../src/services/asyncStatusA11y.js";

// #1246 - keyboard and async-status accessibility.

describe("async status accessibility (#1246)", () => {
  it("normal: pending is a polite busy status and success clears busy", () => {
    const pending = describeStatus("pending", { label: "Saving" });
    expect(pending).toMatchObject({ message: "Saving...", role: "status", ariaLive: "polite", ariaBusy: true });
    const done = describeStatus("success", { label: "Saving" });
    expect(done).toMatchObject({ message: "Saving complete.", ariaBusy: false, controlAriaDisabled: false });
  });

  it("failure: errors are assertive alerts and move focus to retry", () => {
    const err = describeStatus("error", { label: "Deposit" });
    expect(err).toMatchObject({ role: "alert", ariaLive: "assertive", focusTarget: "retry" });
    expect(err.message).toContain("Retry");
  });

  it("retry: announces the attempt number and Enter/Space activate the retry button", () => {
    expect(describeStatus("retrying", { label: "Deposit", attempt: 3 }).message).toContain("attempt 3");
    expect(describeStatus("retrying", { label: "Deposit" }).message).toContain("attempt 2");
    const button = { tagName: "BUTTON" };
    expect(isActivationKey("Enter", button)).toBe(true);
    expect(isActivationKey(" ", button)).toBe(true);
    expect(isActivationKey("Escape", button)).toBe(false);
  });

  it("keyboard: Space in a text field or textarea is not an activation", () => {
    expect(isActivationKey(" ", { tagName: "INPUT", type: "text" })).toBe(false);
    expect(isActivationKey(" ", { tagName: "TEXTAREA" })).toBe(false);
    expect(isActivationKey("Enter", { tagName: "TEXTAREA" })).toBe(false);
    expect(isActivationKey(" ", { tagName: "INPUT", type: "checkbox" })).toBe(true);
  });

  it("authorization: unauthorized keeps the control focusable via aria-disabled and hides details", () => {
    const a = describeStatus("unauthorized", { label: "Withdraw 500 USDC from vault 9" });
    expect(a).toMatchObject({ role: "alert", controlAriaDisabled: true, focusTarget: "signIn", message: "Sign in to continue." });
    expect(a.message).not.toContain("500");
  });

  it("edge: a stale success cannot override unauthorized; duplicates are suppressed", () => {
    expect(nextStatus("unauthorized", "success")).toBe("unauthorized");
    expect(nextStatus("pending", "success")).toBe("success");
    const msg = describeStatus("pending", { label: "Saving" });
    expect(dedupeAnnouncement("Saving...", msg).message).toBe("");
    expect(dedupeAnnouncement("other", msg).message).toBe("Saving...");
  });
});
