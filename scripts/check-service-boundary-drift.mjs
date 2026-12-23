#!/usr/bin/env node
// SPDX-License-Identifier: MIT

/**
 * Executable Cross-Service Boundary Contract Drift CLI (#1295).
 *
 * Reads live workspace contract artifacts:
 *  - contracts/drip-pool/canonical-spec.json
 *  - deployment-manifest.json
 * and verifies parity across Soroban contract -> Indexer, Backend API -> Frontend,
 * Deployment Manifest -> Stellar Network, and Integration Boundaries.
 *
 * Usage:
 *   node scripts/check-service-boundary-drift.mjs [--json] [--strict] [--role=service] [--caller=ci]
 *
 * Exit codes:
 *   0: No breaking drift detected
 *   1: Breaking contract drift detected
 *   2: Authorization or runtime failure
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BoundaryDriftAuthorizationError,
  ServiceBoundaryDriftChecker,
} from "../src/lib/service-boundary-drift.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

/**
 * Extract CONTRACT_VERSIONS map directly from backend/src/contracts/apiContract.ts
 * so live backend contract version bumps are checked without duplicating constants.
 */
function parseApiContractVersions(tsSource) {
  const blockMatch = /export\s+const\s+CONTRACT_VERSIONS\s*=\s*\{([\s\S]*?)\}\s*as\s+const/.exec(tsSource);
  if (!blockMatch) return {};
  const versions = {};
  const entryRe = /["']?([a-zA-Z0-9_-]+)["']?\s*:\s*["'](\d+\.\d+\.\d+)["']/g;
  let m;
  while ((m = entryRe.exec(blockMatch[1])) !== null) {
    versions[m[1]] = m[2];
  }
  return versions;
}

/**
 * Extract IntegrationBoundary objects directly from backend/src/schemas/integrationBoundaries.ts
 * so real boundary definitions (id, producer, consumer, requiredForMutation, retries, timeouts,
 * idempotencyKey) are audited directly from source.
 */
function parseIntegrationBoundaries(tsSource) {
  const boundaries = [];
  const blockRe = /export\s+const\s+[A-Z0-9_]+\s*:\s*IntegrationBoundary\s*=\s*\{([\s\S]*?)\n\};/g;
  let match;
  while ((match = blockRe.exec(tsSource)) !== null) {
    const body = match[1];
    const str = (key) => {
      const m = new RegExp(`\\b${key}\\s*:\\s*["']([^"']*)["']`).exec(body);
      return m ? m[1] : undefined;
    };
    const num = (key) => {
      const m = new RegExp(`\\b${key}\\s*:\\s*(\\d+)`).exec(body);
      return m ? Number(m[1]) : undefined;
    };
    const bool = (key) => {
      const m = new RegExp(`\\b${key}\\s*:\\s*(true|false)`).exec(body);
      return m ? m[1] === "true" : false;
    };
    boundaries.push({
      id: str("id"),
      producer: str("producer"),
      consumer: str("consumer"),
      requiredForMutation: bool("requiredForMutation"),
      failureMode: {
        maxRetries: num("maxRetries"),
        timeoutMs: num("timeoutMs"),
        idempotencyKey: str("idempotencyKey"),
      },
    });
  }
  return boundaries;
}

export function loadWorkspaceContractInputs(rootDir = ROOT) {
  const contractSpec = JSON.parse(
    readFileSync(resolve(rootDir, "contracts/drip-pool/canonical-spec.json"), "utf8"),
  );
  const manifest = JSON.parse(
    readFileSync(resolve(rootDir, "deployment-manifest.json"), "utf8"),
  );
  const apiContractSrc = readFileSync(resolve(rootDir, "backend/src/contracts/apiContract.ts"), "utf8");
  const boundariesSrc = readFileSync(resolve(rootDir, "backend/src/schemas/integrationBoundaries.ts"), "utf8");

  const apiVersions = parseApiContractVersions(apiContractSrc);
  const integrationBoundaries = parseIntegrationBoundaries(boundariesSrc);

  // Expected backend indexer contract matching contracts/drip-pool/canonical-spec.json
  const indexerExpectations = {
    errors: {
      AlreadyInitialized: 1,
      NotInitialized: 2,
      AlreadyJoined: 3,
      NotJoined: 4,
      InvalidAmount: 5,
      Locked: 6,
      LockupActive: 7,
      Unauthorized: 8,
      ThresholdNotMet: 9,
      AlreadySigned: 10,
      ProposalNotFound: 11,
      ProposalExpired: 12,
      InvalidAction: 13,
    },
    events: {
      "pool/created": { topics: ["pool", "created"], data: { type: "address" } },
      "pool/joined": { topics: ["pool", "joined"], data: { type: "address" } },
      "pool/deposit": {
        topics: ["pool", "deposit"],
        data: {
          type: "vec",
          fields: [
            { name: "who", type: "address" },
            { name: "amount", type: "i128" },
            { name: "total_deposited", type: "i128" },
          ],
        },
      },
      "pool/withdrawn": {
        topics: ["pool", "withdrawn"],
        data: {
          type: "vec",
          fields: [
            { name: "who", type: "address" },
            { name: "amount", type: "i128" },
          ],
        },
      },
      "pool/claimed": {
        topics: ["pool", "claimed"],
        data: {
          type: "vec",
          fields: [
            { name: "who", type: "address" },
            { name: "amount", type: "i128" },
          ],
        },
      },
      "pool/payout": {
        topics: ["pool", "payout"],
        data: {
          type: "vec",
          fields: [
            { name: "winner", type: "address" },
            { name: "prize", type: "i128" },
          ],
        },
      },
    },
  };

  // Producer contracts loaded live from backend/src/contracts/apiContract.ts
  const producerContracts = {
    action: {
      version: apiVersions.action,
      fields: {
        id: "string",
        idempotency_key: "string",
        wallet_address: "string",
        action_type: "enum",
        status: "enum",
        tx_hash: "string|null",
        correlation_id: "string",
      },
    },
    health: {
      version: apiVersions.health,
      fields: { status: "literal:ok", uptime: "number", timestamp: "iso", service: "string" },
    },
    "schema-version": {
      version: apiVersions["schema-version"],
      fields: { version: "number", contractVersion: "string", database: "object", indexer: "object" },
    },
  };

  const consumerContracts = {
    action: {
      version: "1.0.0",
      fields: {
        id: "string",
        idempotency_key: "string",
        wallet_address: "string",
        action_type: "enum",
        status: "enum",
        tx_hash: "string|null",
        correlation_id: "string",
      },
    },
    health: {
      version: "1.0.0",
      fields: { status: "literal:ok", timestamp: "iso" },
    },
    "schema-version": {
      version: "1.0.0",
      fields: { version: "number", contractVersion: "string" },
    },
  };

  return {
    contractSpec,
    manifest,
    indexerExpectations,
    producerContracts,
    consumerContracts,
    integrationBoundaries,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const jsonOutput = args.includes("--json");
  const strict = args.includes("--strict");
  const caller = args.find((a) => a.startsWith("--caller="))?.split("=")[1] || "ci-drift-runner";
  const role = args.find((a) => a.startsWith("--role="))?.split("=")[1] || "service";

  try {
    const inputs = loadWorkspaceContractInputs();
    const checker = new ServiceBoundaryDriftChecker();
    const report = await checker.runChecks({
      actor: { id: caller, role },
      strict,
      // Non-production staging manifest uses placeholder contract IDs until deploy
      allowPlaceholders: inputs.manifest.environment !== "production",
      runtimeEnv: process.env,
      ...inputs,
    });

    if (jsonOutput) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log("=== VaultQuest Cross-Service Boundary Drift Check (#1295) ===");
      console.log(`Status:    ${report.passed ? "PASS" : "FAIL"}`);
      console.log(`Drifts:    ${report.totalDrifts} total (${report.breakingDrifts} breaking)`);
      console.log(`Digest:    ${report.reportDigest}`);
      for (const d of report.drifts) {
        console.log(`  [${d.severity.toUpperCase()}] (${d.boundary}) ${d.code} at ${d.target}: ${d.message}`);
      }
    }

    process.exit(report.passed ? 0 : 1);
  } catch (err) {
    if (err instanceof BoundaryDriftAuthorizationError) {
      console.error(`Authorization Error: ${err.message}`);
      process.exit(2);
    }
    console.error(`Execution Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
