// SPDX-License-Identifier: MIT

/**
 * Incident runbook verification scripts (#1296).
 *
 * Covers:
 *  - Normal path: verifies real workspace runbooks (INCIDENT_DRILL_RUNBOOK.md,
 *    retention-cleanup-preview.md), Stellar RPC getHealth/getNetwork invariants,
 *    and ordered verification procedures.
 *  - Failure path: detects missing runbook sections, broken script references,
 *    unhealthy/stale Stellar RPC, indexer falling outside RPC ledgerRetentionWindow,
 *    and executes automatic LIFO rollback on mid-procedure failure.
 *  - Retry & idempotency path: retries transient step failures with bounded
 *    backoff and deduplicates repeated executionId runs in O(1).
 *  - Authorization path: enforces operator RBAC, scopes, and production
 *    live-execution guardrails.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  IncidentRunbookVerifier,
  RUNBOOK_ERROR_CODES,
  RunbookAuthorizationError,
  verifyRunbookDocument,
  verifyStellarRpcRunbookProbe,
} from "../../src/lib/incident-runbook-verifier.mjs";
import { STELLAR_NETWORK_PASSPHRASES } from "../../src/lib/service-boundary-drift.mjs";
import { loadWorkspaceRunbookContext } from "../../scripts/verify-incident-runbooks.mjs";

describe("incident runbook verification scripts (#1296)", () => {
  const commander = { id: "ic-1", role: "incident_commander" };
  const auditor = { id: "auditor-1", role: "auditor" };
  const viewer = { id: "viewer-1", role: "user" };

  it("normal path: verifies live workspace runbooks and healthy Stellar RPC + procedure execution", async () => {
    const { availableScripts, documents } = loadWorkspaceRunbookContext();
    const verifier = new IncidentRunbookVerifier();

    const docReport = verifier.verifyDocuments({
      operator: auditor,
      documents,
      availableScripts,
    });
    assert.equal(docReport.passed, true);
    assert.equal(docReport.totalDocuments, 2);
    assert.equal(docReport.failedDocuments, 0);

    const nowSec = 1797530000;
    const rpcCheck = verifyStellarRpcRunbookProbe({
      health: {
        status: "healthy",
        latestLedger: 600000,
        latestLedgerCloseTime: String(nowSec - 6),
        oldestLedger: 582720,
        oldestLedgerCloseTime: String(nowSec - 86400),
        ledgerRetentionWindow: 17281,
      },
      network: {
        passphrase: STELLAR_NETWORK_PASSPHRASES.mainnet,
        protocolVersion: 22,
      },
      expectedPassphrase: STELLAR_NETWORK_PASSPHRASES.mainnet,
      indexerLedger: 599997,
      nowUnixSeconds: nowSec,
    });
    assert.equal(rpcCheck.passed, true);

    const proc = await verifier.executeProcedure({
      executionId: "exec-normal-1",
      runbookId: "stuck_deposit",
      operator: commander,
      environment: "sandbox",
      mode: "dry_run",
      steps: [
        {
          id: "scan_stale",
          description: "Scan stale pending deposits",
          execute: async () => ({ staleCount: 0 }),
          verify: (out) => out.staleCount === 0,
        },
        {
          id: "verify_rpc",
          description: "Verify Stellar RPC health",
          execute: async () => rpcCheck,
          verify: (out) => out.passed,
        },
      ],
    });
    assert.equal(proc.passed, true);
    assert.equal(proc.rollbackStatus, "not_needed");
    assert.equal(proc.steps.length, 2);
  });

  it("failure & rollback path: detects missing sections, broken scripts, RPC retention violations, and runs LIFO rollback", async () => {
    // 1. Runbook document missing Rollback + Escalation sections and referencing nonexistent script
    const badDoc = verifyRunbookDocument({
      name: "broken-runbook.md",
      content: [
        "# Broken Runbook",
        "## Scenario",
        "Something failed.",
        "## Recovery Steps",
        "```bash",
        "npm run nonexistent:script",
        "```",
        "## Verification Checks",
        "- Check logs",
      ].join("\n"),
      availableScripts: new Set(["drill", "test"]),
    });
    assert.equal(badDoc.passed, false);
    const findingCodes = new Set(badDoc.findings.map((f) => f.code));
    assert.ok(findingCodes.has(RUNBOOK_ERROR_CODES.MISSING_REQUIRED_SECTION));
    assert.ok(findingCodes.has(RUNBOOK_ERROR_CODES.BROKEN_SCRIPT_REFERENCE));

    // 2. Stellar RPC retention window violation + stale ledger + passphrase mismatch
    const nowSec = 1797530000;
    const badRpc = verifyStellarRpcRunbookProbe({
      health: {
        status: "healthy",
        latestLedger: 600000,
        latestLedgerCloseTime: String(nowSec - 300), // 300s stale (> 60s limit)
        oldestLedger: 582720,
        ledgerRetentionWindow: 17281,
      },
      network: {
        passphrase: STELLAR_NETWORK_PASSPHRASES.testnet,
        protocolVersion: 19,
      },
      expectedPassphrase: STELLAR_NETWORK_PASSPHRASES.mainnet,
      indexerLedger: 580000, // older than oldestLedger (outside retention window!)
      nowUnixSeconds: nowSec,
    });
    assert.equal(badRpc.passed, false);
    const rpcCodes = new Set(badRpc.issues.map((i) => i.code));
    assert.ok(rpcCodes.has(RUNBOOK_ERROR_CODES.RPC_LEDGER_STALE));
    assert.ok(rpcCodes.has(RUNBOOK_ERROR_CODES.INDEXER_OUTSIDE_RETENTION_WINDOW));
    assert.ok(rpcCodes.has(RUNBOOK_ERROR_CODES.PASSPHRASE_MISMATCH));
    assert.ok(rpcCodes.has(RUNBOOK_ERROR_CODES.PROTOCOL_VERSION_TOO_LOW));

    // 3. Automatic LIFO rollback when step 3 fails
    const rollbackOrder = [];
    const verifier = new IncidentRunbookVerifier({ maxRetries: 0 });
    const failedProc = await verifier.executeProcedure({
      executionId: "exec-rollback-1",
      runbookId: "settlement_timeout",
      operator: commander,
      environment: "sandbox",
      mode: "verify",
      steps: [
        {
          id: "step_1_pause",
          execute: async () => ({ token: "t1" }),
          rollback: async () => rollbackOrder.push("step_1_pause"),
        },
        {
          id: "step_2_snapshot",
          execute: async () => ({ snapId: "s2" }),
          rollback: async () => rollbackOrder.push("step_2_snapshot"),
        },
        {
          id: "step_3_replay",
          execute: async () => {
            throw new Error("permanent settlement contract revert");
          },
        },
      ],
    });

    assert.equal(failedProc.passed, false);
    assert.equal(failedProc.rollbackStatus, "succeeded");
    assert.deepEqual(rollbackOrder, ["step_2_snapshot", "step_1_pause"]);
  });

  it("retry & idempotency path: retries transient step errors and deduplicates repeated executionId calls", async () => {
    const verifier = new IncidentRunbookVerifier({ maxRetries: 2, retryDelayMs: 1 });
    let attempts = 0;

    const first = await verifier.executeProcedure({
      executionId: "exec-retry-1",
      runbookId: "indexer_lag",
      operator: commander,
      environment: "test",
      mode: "verify",
      steps: [
        {
          id: "poll_indexer",
          execute: async () => {
            attempts += 1;
            if (attempts === 1) {
              const err = new Error("transient RPC 503");
              err.retryable = true;
              throw err;
            }
            return { lag: 2 };
          },
          verify: (out) => out.lag <= 5,
        },
      ],
    });

    assert.equal(first.passed, true);
    assert.equal(first.retriesUsed, 1);
    assert.equal(attempts, 2);

    // Repeating same executionId returns cached report in O(1) without re-running step
    const duplicate = await verifier.executeProcedure({
      executionId: "exec-retry-1",
      runbookId: "indexer_lag",
      operator: commander,
      environment: "test",
      mode: "verify",
      steps: [],
    });
    assert.equal(duplicate.deduplicatedRetry, true);
    assert.equal(duplicate.reportDigest, first.reportDigest);
    assert.equal(attempts, 2);
  });

  it("authorization path: enforces operator RBAC and blocks non-dry-run production execution", async () => {
    const verifier = new IncidentRunbookVerifier();

    // Viewer blocked from doc verification and procedure execution
    assert.throws(
      () => verifier.verifyDocuments({ operator: viewer, documents: [] }),
      (err) => err instanceof RunbookAuthorizationError && err.statusCode === 403,
    );

    await assert.rejects(
      () =>
        verifier.executeProcedure({
          runbookId: "stuck_deposit",
          operator: viewer,
          environment: "sandbox",
          steps: [],
        }),
      (err) => err instanceof RunbookAuthorizationError && err.statusCode === 403,
    );

    // Auditor can verify docs, but cannot execute live procedures without runbook:execute scope
    await assert.rejects(
      () =>
        verifier.executeProcedure({
          runbookId: "stuck_deposit",
          operator: auditor,
          environment: "sandbox",
          steps: [],
        }),
      (err) => err instanceof RunbookAuthorizationError && err.statusCode === 403,
    );

    // Even incident_commander cannot run live non-dry-run drills in production without explicit allowProductionReadOnly
    await assert.rejects(
      () =>
        verifier.executeProcedure({
          runbookId: "stuck_deposit",
          operator: commander,
          environment: "production",
          mode: "live",
          steps: [],
        }),
      (err) =>
        err instanceof RunbookAuthorizationError &&
        err.code === RUNBOOK_ERROR_CODES.PRODUCTION_MUTATION_BLOCKED,
    );

    // Dry-run in production is permitted for authorized operators
    const prodDryRun = await verifier.executeProcedure({
      runbookId: "stuck_deposit",
      operator: commander,
      environment: "production",
      mode: "dry_run",
      steps: [{ id: "noop", execute: async () => true }],
    });
    assert.equal(prodDryRun.passed, true);
  });
});
