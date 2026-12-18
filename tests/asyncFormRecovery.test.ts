import { describe, expect, it } from "vitest";
import {
  createInitialFormRecoveryState,
  mapAsyncFormError,
  retryAsyncFormSubmit,
} from "../src/lib/asyncFormRecovery";

describe("accessible async form error recovery", () => {
  it("recovers from transient errors with assertive aria-live announcement", async () => {
    const failed = mapAsyncFormError(new Error("Network timeout"), 0);
    expect(failed.status).toBe("error");
    expect(failed.retryable).toBe(true);
    expect(failed.ariaLive).toBe("assertive");

    const retried = await retryAsyncFormSubmit(failed, async () => "ok");
    expect(retried.state.status).toBe("recovered");
    expect(retried.state.errorMessage).toBeNull();
    expect(retried.data).toBe("ok");
  });

  it("blocks retry on unauthorized errors", async () => {
    const initial = createInitialFormRecoveryState();
    expect(initial.status).toBe("idle");

    const authErr = mapAsyncFormError(new Error("403 Forbidden"), 0);
    expect(authErr.retryable).toBe(false);

    const blocked = await retryAsyncFormSubmit(authErr, async () => "should-not-run");
    expect(blocked.data).toBeUndefined();
    expect(blocked.state.status).toBe("error");
  });
});
