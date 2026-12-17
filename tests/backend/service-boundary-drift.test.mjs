// SPDX-License-Identifier: MIT

/**
 * Contract drift checks across service boundaries (#1295).
 *
 * Covers:
 *  - Normal path: live workspace canonical-spec.json + deployment-manifest.json
 *    pass all 4 service boundaries; additive non-breaking contract fields pass
 *    default mode and flag in strict mode.
 *  - Failure path: detects Soroban error code remapping, event topic/field drift,
 *    API SemVer breaking major/minor mismatch, Stellar passphrase/protocol drift,
 *    forged SEP-0023 contract IDs, and missing mutation idempotency keys.
 *  - Retry & rollback path: retries transient live RPC getNetwork probe failures,
 *    fails closed on retry exhaustion, and rolls back baseline snapshots.
 *  - Authorization path: enforces RBAC/scopes for drift checks and baseline
 *    updates/rollbacks.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  BoundaryDriftAuthorizationError,
  BoundaryDriftError,
  DRIFT_CODES,
  STELLAR_NETWORK_PASSPHRASES,
  ServiceBoundaryDriftChecker,
} from "../../src/lib/service-boundary-drift.mjs";
import { encodeStellarStrKey } from "../../src/lib/fail-closed-content-validator.mjs";
import { loadWorkspaceContractInputs } from "../../scripts/check-service-boundary-drift.mjs";

describe("contract drift checks across service boundaries (#1295)", () => {
  const validContractId = encodeStellarStrKey("contract", randomBytes(32));
  const releaseMgr = { id: "rel-1", role: "release_manager" };
  const serviceActor = { id: "ci-runner", role: "service" };
  const viewer = { id: "viewer-1", role: "user" };

  it("normal path: validates live workspace contracts across all 4 boundaries and handles non-breaking additive fields", async () => {
    const workspace = loadWorkspaceContractInputs();
    // Verify real workspace sources were parsed directly from disk
    assert.equal(workspace.integrationBoundaries.length, 8);
    assert.equal(workspace.producerContracts["schema-version"].version, "1.1.0");
    const checker = new ServiceBoundaryDriftChecker({ baseline: { version: "1.0.0" } });

    const liveReport = await checker.runChecks({
      actor: serviceActor,
      allowPlaceholders: true,
      rpcNetwork: {
        passphrase: STELLAR_NETWORK_PASSPHRASES.testnet,
        protocolVersion: 22,
      },
      ...workspace,
    });

    assert.equal(liveReport.passed, true);
    assert.equal(liveReport.breakingDrifts, 0);
    assert.equal(liveReport.reportDigest.length, 64);

    // Additive optional field in contract spec is non-breaking (passes default, fails strict)
    const specWithAdditiveField = structuredClone(workspace.contractSpec);
    specWithAdditiveField.events["pool/deposit"].data.fields.push({ name: "round_id", type: "u64" });

    const nonStrict = await checker.runChecks({
      actor: serviceActor,
      strict: false,
      allowPlaceholders: true,
      ...workspace,
      contractSpec: specWithAdditiveField,
    });
    assert.equal(nonStrict.passed, true);
    assert.equal(nonStrict.totalDrifts, 1);
    assert.equal(nonStrict.drifts[0].code, DRIFT_CODES.ADDITIVE_FIELD);

    const strictReport = await checker.runChecks({
      actor: serviceActor,
      strict: true,
      allowPlaceholders: true,
      ...workspace,
      contractSpec: specWithAdditiveField,
    });
    assert.equal(strictReport.passed, false);
  });

  it("failure path: catches Soroban spec drift, API SemVer mismatch, passphrase/StrKey drift, and missing idempotency keys", async () => {
    const workspace = loadWorkspaceContractInputs();
    const checker = new ServiceBoundaryDriftChecker();

    const driftedSpec = structuredClone(workspace.contractSpec);
    driftedSpec.errors.Unauthorized = 99; // remapped error code
    driftedSpec.events["pool/deposit"].topics = ["pool", "deposited_v2"]; // topic drift
    driftedSpec.events["pool/payout"].data.fields[1].type = "u128"; // XDR type drift

    const driftedProducer = structuredClone(workspace.producerContracts);
    driftedProducer.action.version = "2.0.0"; // breaking major version bump
    delete driftedProducer.health.fields.timestamp; // removed field

    const prodManifest = {
      environment: "production",
      network: { name: "mainnet", passphrase: STELLAR_NETWORK_PASSPHRASES.testnet }, // wrong passphrase for mainnet!
      contracts: { dripPool: { contractId: "INVALID_CONTRACT_ID" } },
    };

    const brokenBoundaries = [
      {
        id: "unsafe_mutation",
        producer: "LedgerService",
        consumer: "SorobanRPC",
        requiredForMutation: true,
        failureMode: { maxRetries: 99, timeoutMs: 0, idempotencyKey: "" },
      },
    ];

    const report = await checker.runChecks({
      actor: releaseMgr,
      contractSpec: driftedSpec,
      indexerExpectations: workspace.indexerExpectations,
      producerContracts: driftedProducer,
      consumerContracts: workspace.consumerContracts,
      manifest: prodManifest,
      rpcNetwork: { passphrase: STELLAR_NETWORK_PASSPHRASES.mainnet, protocolVersion: 19 },
      integrationBoundaries: brokenBoundaries,
    });

    assert.equal(report.passed, false);
    const codes = new Set(report.drifts.map((d) => d.code));
    assert.ok(codes.has(DRIFT_CODES.ERROR_CODE_DRIFT));
    assert.ok(codes.has(DRIFT_CODES.TOPIC_MISMATCH));
    assert.ok(codes.has(DRIFT_CODES.FIELD_TYPE_DRIFT));
    assert.ok(codes.has(DRIFT_CODES.API_VERSION_INCOMPATIBLE));
    assert.ok(codes.has(DRIFT_CODES.FIELD_REMOVED));
    assert.ok(codes.has(DRIFT_CODES.PASSPHRASE_MISMATCH));
    assert.ok(codes.has(DRIFT_CODES.INVALID_CONTRACT_ID));
    assert.ok(codes.has(DRIFT_CODES.PROTOCOL_VERSION_DRIFT));
    assert.ok(codes.has(DRIFT_CODES.MISSING_IDEMPOTENCY_KEY));
    assert.ok(codes.has(DRIFT_CODES.UNBOUNDED_RETRY_POLICY));
  });

  it("retry & rollback path: retries transient RPC probes, fails closed on exhaustion, and rolls back baselines", async () => {
    const checker = new ServiceBoundaryDriftChecker({
      baseline: { release: "v1.0.0" },
      maxRetries: 2,
      retryDelayMs: 1,
    });

    const manifest = {
      environment: "production",
      network: { name: "mainnet", passphrase: STELLAR_NETWORK_PASSPHRASES.mainnet },
      contracts: { dripPool: { contractId: validContractId } },
    };

    let attempts = 0;
    const recovered = await checker.runChecks({
      actor: serviceActor,
      manifest,
      rpcNetworkFetcher: async () => {
        attempts += 1;
        if (attempts === 1) {
          const err = new Error("503 RPC temporarily unavailable");
          err.retryable = true;
          throw err;
        }
        return { passphrase: STELLAR_NETWORK_PASSPHRASES.mainnet, protocolVersion: 22 };
      },
    });
    assert.equal(recovered.passed, true);
    assert.equal(recovered.retriesUsed, 1);
    assert.equal(attempts, 2);

    // Exhausted retries fail closed with BOUNDARY_PROBE_UNAVAILABLE
    const failedProbe = await checker.runChecks({
      actor: serviceActor,
      manifest,
      rpcNetworkFetcher: async () => {
        const err = new Error("RPC timeout");
        err.retryable = true;
        throw err;
      },
    });
    assert.equal(failedProbe.passed, false);
    assert.equal(failedProbe.retriesUsed, 2);
    assert.equal(failedProbe.drifts[0].code, DRIFT_CODES.BOUNDARY_PROBE_UNAVAILABLE);

    // Baseline promotion + rollback
    const promoted = checker.updateBaseline({
      actor: releaseMgr,
      baseline: { release: "v1.1.0" },
      reason: "Promote v1.1.0 baseline",
    });
    assert.equal(promoted.baselineVersion, 2);

    const rolledBack = checker.rollbackBaseline({ actor: releaseMgr, reason: "Revert bad baseline" });
    assert.equal(rolledBack.rolledBackToVersion, 1);

    assert.throws(
      () => checker.rollbackBaseline({ actor: releaseMgr }),
      (err) => err instanceof BoundaryDriftError && err.code === DRIFT_CODES.ROLLBACK_UNAVAILABLE,
    );
  });

  it("authorization path: restricts drift execution and baseline updates to authorized roles/scopes", async () => {
    const checker = new ServiceBoundaryDriftChecker({ baseline: { release: "v1.0.0" } });

    await assert.rejects(
      () => checker.runChecks({ actor: viewer, manifest: { environment: "staging", network: { name: "testnet", passphrase: STELLAR_NETWORK_PASSPHRASES.testnet } } }),
      (err) => err instanceof BoundaryDriftAuthorizationError && err.statusCode === 403,
    );

    // Service role can check drift, but cannot mutate baseline without drift:baseline:write
    assert.throws(
      () => checker.updateBaseline({ actor: serviceActor, baseline: { release: "v2.0.0" } }),
      (err) => err instanceof BoundaryDriftAuthorizationError && err.statusCode === 403,
    );

    // Scoped actor with drift:baseline:write succeeds
    const scopedBot = { id: "release-bot", role: "service", scopes: ["drift:baseline:write"] };
    assert.equal(checker.updateBaseline({ actor: scopedBot, baseline: { release: "v2.0.0" } }).baselineVersion, 2);
  });
});
