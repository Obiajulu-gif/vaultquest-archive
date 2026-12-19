import { describe, expect, it } from "vitest";
import { getRareFailureFixture, RARE_FAILURE_FIXTURES } from "../src/lib/rareFailureFixtures";

describe("contributor rare failure seed fixtures", () => {
  it("provides retryable and authorization failure fixtures", () => {
    expect(RARE_FAILURE_FIXTURES.length).toBeGreaterThanOrEqual(4);
    const stale = getRareFailureFixture("stale_nonce");
    expect(stale.retryable).toBe(true);
    expect(stale.httpStatus).toBe(409);

    const expired = getRareFailureFixture("expired_attestation");
    expect(expired.retryable).toBe(false);
    expect(expired.httpStatus).toBe(401);
  });
});
