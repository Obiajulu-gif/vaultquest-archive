// SPDX-License-Identifier: MIT

/**
 * Fail-closed validation for untrusted content (#1294).
 *
 * Covers:
 *  - Normal path: valid vault metadata, import rows, SEP-0023 Stellar G/C
 *    StrKeys, and HTTPS allowlisted URLs pass with frozen output and digest.
 *  - Failure path: rejects HTML/XSS, BiDi Trojan Source chars, control chars,
 *    SSRF URLs (IP literals, decimal/hex/IPv6, embedded creds, unallowlisted
 *    hosts), prototype pollution (__proto__), circular refs, depth/node bombs,
 *    CSV formula prefixes, unknown profiles/fields, and leaked Stellar S... seeds.
 *  - Retry & rollback path: retries transient external verifier errors with
 *    bounded backoff, fails closed when retries exhaust, and rolls back policy
 *    changes safely.
 *  - Authorization path: enforces RBAC/scopes for policy mutation, rollback,
 *    and quarantine inspection.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  CONTENT_VALIDATION_CODES,
  ContentPolicyError,
  ContentValidationAuthorizationError,
  FailClosedContentValidator,
  encodeStellarStrKey,
  inspectPayloadStructure,
  validateStellarStrKey,
  validateUntrustedText,
  validateUntrustedUrl,
} from "../../src/lib/fail-closed-content-validator.mjs";

describe("fail-closed validation for untrusted content (#1294)", () => {
  const validAccount = encodeStellarStrKey("account", randomBytes(32));
  const validContract = encodeStellarStrKey("contract", randomBytes(32));
  const validSecretSeed = encodeStellarStrKey("secret", randomBytes(32));

  const admin = { id: "admin-1", role: "admin" };
  const auditor = { id: "auditor-1", role: "auditor" };
  const regularUser = { id: "user-1", role: "user" };

  it("normal path: accepts valid SEP-0023 Stellar addresses, HTTPS allowlisted URLs, and schema-compliant payloads", async () => {
    assert.equal(validAccount.startsWith("G"), true);
    assert.equal(validContract.startsWith("C"), true);
    assert.equal(validSecretSeed.startsWith("S"), true);

    assert.equal(validateStellarStrKey(validAccount, ["account"]).valid, true);
    assert.equal(validateStellarStrKey(validContract, ["contract"]).valid, true);
    // Official SEP-0023 test vectors
    assert.equal(
      validateStellarStrKey("GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ", ["account"]).valid,
      true,
    );
    assert.equal(
      validateStellarStrKey("CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA", ["contract"]).valid,
      true,
    );
    // Harmless English words containing "on..." are not false-positived
    assert.equal(validateUntrustedText("online = true, once = 1").valid, true);

    const validator = new FailClosedContentValidator({
      allowedHosts: ["docs.vaultquest.io", "*.stellar.org"],
    });

    const result = await validator.validate(
      "vault_metadata",
      {
        name: "USDC Prize Vault Q4",
        description: "No-loss Soroban prize savings pool.\nPrincipal remains withdrawable.",
        contractId: validContract,
        adminWallet: validAccount,
        docsUrl: "https://docs.vaultquest.io/pools/usdc",
      },
      { correlationId: "corr-normal-1" },
    );

    assert.equal(result.valid, true);
    assert.equal(result.violations.length, 0);
    assert.equal(result.data.name, "USDC Prize Vault Q4");
    assert.equal(Object.isFrozen(result.data), true);
    assert.equal(result.contentDigest.length, 64);

    // Import row with 7-decimal Stellar stroop precision
    const rowRes = await validator.validate("import_row", {
      vaultId: "vault_usdc_1",
      label: "Weekly Savings Pool",
      walletAddress: validAccount,
      amount: "1250.1234567",
      destinationUrl: "https://developers.stellar.org/docs",
      memo: "Round 14 deposit",
    });
    assert.equal(rowRes.valid, true);
  });

  it("failure path: fails closed on XSS, BiDi spoofing, SSRF URLs, prototype pollution, secret seeds, and structural bombs", async () => {
    const validator = new FailClosedContentValidator({
      allowedHosts: ["docs.vaultquest.io"],
      limits: { maxDepth: 4, maxNodes: 50 },
    });

    // 1. Unknown profile fails closed
    const unknownProfile = await validator.validate("unregistered_profile", { foo: "bar" });
    assert.equal(unknownProfile.valid, false);
    assert.equal(unknownProfile.violations[0].code, CONTENT_VALIDATION_CODES.UNKNOWN_PROFILE);

    // 2. HTML / XSS, DOM handlers, BiDi Trojan Source, Unicode Tag smuggling & CSV formula rejected
    assert.equal(validateUntrustedText("<script>alert(1)</script>").code, CONTENT_VALIDATION_CODES.MARKUP_FORBIDDEN);
    assert.equal(validateUntrustedText("onclick=alert(1)").code, CONTENT_VALIDATION_CODES.MARKUP_FORBIDDEN);
    assert.equal(validateUntrustedText("safe\u202Etxt.exe").code, CONTENT_VALIDATION_CODES.BIDI_OR_INVISIBLE_CHAR);
    assert.equal(validateUntrustedText("hidden\u{E0001}tag").code, CONTENT_VALIDATION_CODES.BIDI_OR_INVISIBLE_CHAR);
    assert.equal(validateUntrustedText("bad\u0000null").code, CONTENT_VALIDATION_CODES.CONTROL_CHAR_FORBIDDEN);
    assert.equal(
      validateUntrustedText("=CMD|' /C calc'!A0", { forbidSpreadsheetFormula: true }).code,
      CONTENT_VALIDATION_CODES.SPREADSHEET_FORMULA_FORBIDDEN,
    );

    // 3. Leaked Stellar secret seed (S...) rejected in both StrKey and free text
    assert.equal(
      validateStellarStrKey(validSecretSeed, ["account", "contract"]).code,
      CONTENT_VALIDATION_CODES.SECRET_SEED_DETECTED,
    );
    assert.equal(
      validateUntrustedText(`my backup key is ${validSecretSeed}`).code,
      CONTENT_VALIDATION_CODES.SECRET_SEED_DETECTED,
    );

    // 4. Forged StrKey checksum rejected
    const corruptedAccount = `${validAccount.slice(0, 55)}${validAccount[55] === "A" ? "B" : "A"}`;
    assert.equal(
      validateStellarStrKey(corruptedAccount, ["account"]).code,
      CONTENT_VALIDATION_CODES.INVALID_STELLAR_STRKEY,
    );

    // 5. SSRF & unsafe URL vectors fail closed
    const urlOpts = { allowedHosts: ["docs.vaultquest.io"] };
    assert.equal(validateUntrustedUrl("javascript:alert(1)", urlOpts).valid, false);
    assert.equal(validateUntrustedUrl("https://169.254.169.254/latest/meta-data", urlOpts).valid, false);
    assert.equal(validateUntrustedUrl("https://127.0.0.1/", urlOpts).valid, false);
    assert.equal(validateUntrustedUrl("https://2130706433/", urlOpts).valid, false); // decimal IP SSRF
    assert.equal(validateUntrustedUrl("https://0x7f000001/", urlOpts).valid, false); // hex IP SSRF
    assert.equal(validateUntrustedUrl("https://[::1]/", urlOpts).valid, false);
    assert.equal(validateUntrustedUrl("https://user:pass@docs.vaultquest.io/", urlOpts).valid, false);
    assert.equal(validateUntrustedUrl("https://docs.vaultquest.io:8443/", urlOpts).valid, false);
    assert.equal(validateUntrustedUrl("https://evil.example.com/", urlOpts).valid, false);
    assert.equal(validateUntrustedUrl("https://docs.vaultquest.io/", { allowedHosts: [] }).valid, false);

    // 6. Prototype pollution key via JSON.parse fails closed
    const polluted = JSON.parse('{"name":"Pool","__proto__":{"isAdmin":true}}');
    const pollutedRes = await validator.validate("vault_metadata", polluted);
    assert.equal(pollutedRes.valid, false);
    assert.equal(pollutedRes.violations[0].code, CONTENT_VALIDATION_CODES.PROTOTYPE_POLLUTION_KEY);

    // 7. Unknown field rejected (default-deny)
    const extraFieldRes = await validator.validate("vault_metadata", {
      name: "Valid Pool",
      contractId: validContract,
      adminWallet: validAccount,
      unexpectedFlag: true,
    });
    assert.equal(extraFieldRes.valid, false);
    assert.equal(extraFieldRes.violations[0].code, CONTENT_VALIDATION_CODES.UNKNOWN_FIELD);

    // 8. Circular reference & excessive nesting depth fail closed without stack overflow; harmless DAG passes
    const shared = { tag: "ok" };
    assert.equal(inspectPayloadStructure({ a: shared, b: shared }).valid, true);
    const cyclic = { name: "cycle" };
    cyclic.self = cyclic;
    assert.equal(inspectPayloadStructure(cyclic).code, CONTENT_VALIDATION_CODES.CIRCULAR_REFERENCE);

    let deep = { leaf: "x" };
    for (let i = 0; i < 10; i += 1) deep = { nested: deep };
    assert.equal(inspectPayloadStructure(deep, { maxDepth: 4 }).code, CONTENT_VALIDATION_CODES.MAX_DEPTH_EXCEEDED);
  });

  it("retry & rollback path: retries transient verifier errors, fails closed on exhaustion, and rolls back policy updates", async () => {
    let calls = 0;
    const flakyVerifier = async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("upstream reputation service timeout");
        err.retryable = true;
        throw err;
      }
      return { allowed: true };
    };

    const validator = new FailClosedContentValidator({
      allowedHosts: ["docs.vaultquest.io"],
      externalVerifier: flakyVerifier,
      maxRetries: 2,
      retryDelayMs: 1,
    });

    const payload = {
      name: "Retry Test Vault",
      contractId: validContract,
      adminWallet: validAccount,
      docsUrl: "https://docs.vaultquest.io/retry",
    };

    const recovered = await validator.validate("vault_metadata", payload);
    assert.equal(recovered.valid, true);
    assert.equal(recovered.retriesUsed, 1);
    assert.equal(calls, 2);

    // Permanent verifier outage fails closed after exhausting retries
    let failCalls = 0;
    const alwaysDownValidator = new FailClosedContentValidator({
      allowedHosts: ["docs.vaultquest.io"],
      externalVerifier: async () => {
        failCalls += 1;
        const err = new Error("verifier unreachable");
        err.retryable = true;
        throw err;
      },
      maxRetries: 2,
      retryDelayMs: 1,
    });
    const failedClosed = await alwaysDownValidator.validate("vault_metadata", payload);
    assert.equal(failedClosed.valid, false);
    assert.equal(failCalls, 3); // 1 initial + 2 retries
    assert.equal(failedClosed.violations[0].code, CONTENT_VALIDATION_CODES.VERIFIER_UNAVAILABLE);

    // Policy update + rollback restores previous allowlist atomically
    const updated = validator.updatePolicy({
      actor: admin,
      allowedHosts: ["staging.vaultquest.io"],
      reason: "Temporary staging test",
    });
    assert.equal(updated.policyVersion, 2);
    const blockedUnderV2 = await validator.validate("vault_metadata", payload);
    assert.equal(blockedUnderV2.valid, false);

    const rolled = validator.rollbackPolicy({ actor: admin, reason: "Restore production allowlist" });
    assert.equal(rolled.rolledBackToVersion, 1);
    const allowedAgain = await validator.validate("vault_metadata", payload);
    assert.equal(allowedAgain.valid, true);

    // Rollback with empty history returns 409
    assert.throws(
      () => validator.rollbackPolicy({ actor: admin }),
      (err) => err instanceof ContentPolicyError && err.code === CONTENT_VALIDATION_CODES.ROLLBACK_UNAVAILABLE,
    );
  });

  it("authorization path: restricts policy mutations, rollbacks, and quarantine inspection to authorized roles/scopes", async () => {
    const validator = new FailClosedContentValidator({ allowedHosts: ["docs.vaultquest.io"] });
    await validator.validate("unknown", {});

    // Regular user cannot update policy, rollback, or inspect quarantine
    assert.throws(
      () => validator.updatePolicy({ actor: regularUser, allowedHosts: ["evil.com"] }),
      (err) => err instanceof ContentValidationAuthorizationError && err.statusCode === 403,
    );
    assert.throws(
      () => validator.rollbackPolicy({ actor: regularUser }),
      (err) => err instanceof ContentValidationAuthorizationError && err.statusCode === 403,
    );
    assert.throws(
      () => validator.listQuarantine({ actor: regularUser }),
      (err) => err instanceof ContentValidationAuthorizationError && err.statusCode === 403,
    );

    // Auditor can inspect redacted quarantine metadata, but cannot modify policy
    const quarantined = validator.listQuarantine({ actor: auditor });
    assert.equal(quarantined.length, 1);
    assert.equal(quarantined[0].codes[0], CONTENT_VALIDATION_CODES.UNKNOWN_PROFILE);
    assert.throws(
      () => validator.updatePolicy({ actor: auditor, allowedHosts: ["docs.vaultquest.io"] }),
      (err) => err instanceof ContentValidationAuthorizationError && err.statusCode === 403,
    );

    // Scoped service account with content:policy:write is permitted
    const policyBot = { id: "policy-bot", role: "service", scopes: ["content:policy:write"] };
    assert.equal(
      validator.updatePolicy({ actor: policyBot, allowedHosts: ["docs.vaultquest.io"] }).policyVersion,
      2,
    );
  });
});
