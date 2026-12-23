// SPDX-License-Identifier: MIT

/**
 * Contract Drift Checks Across Service Boundaries (#1295).
 *
 * Verifies contract parity across VaultQuest's 4 service boundaries:
 *  1. Soroban Contract Spec (canonical-spec.json) <-> Backend Indexer
 *  2. Backend HTTP API Contracts <-> Frontend / Wallet Client
 *  3. Deployment Manifest <-> Runtime Environment & Stellar RPC (getNetwork)
 *  4. Service-to-Service Integration Boundary Policies (retries, idempotency)
 *
 * Standards aligned:
 *  - Stellar SEP-0023 StrKey contract ID verification (reuses validateStellarStrKey)
 *  - Official Stellar network passphrases & Soroban ContractEvent topic/field schemas
 *  - SemVer backward-compatibility rules across producer/consumer contracts
 *
 * Complexity:
 *  - checkContractIndexerBoundary: O(E_err + E_ev * F) time, O(F + D) space
 *  - checkApiClientBoundary: O(R * F) time, O(F + D) space
 *  - checkManifestNetworkBoundary: O(K) time, O(D) space
 *  - checkIntegrationBoundaryContracts: O(B) time, O(B + D) space
 *  where D = detected drift findings.
 */

import { createHash } from "node:crypto";
import { validateStellarStrKey } from "./fail-closed-content-validator.mjs";

export const STELLAR_NETWORK_PASSPHRASES = Object.freeze({
  mainnet: "Public Global Stellar Network ; September 2015",
  testnet: "Test SDF Network ; September 2015",
  futurenet: "Test SDF Future Network ; October 2022",
  standalone: "Standalone Network ; February 2017",
});

export const DRIFT_CODES = Object.freeze({
  ERROR_CODE_DRIFT: "BOUNDARY_ERROR_CODE_DRIFT",
  MISSING_EVENT: "BOUNDARY_MISSING_EVENT",
  TOPIC_MISMATCH: "BOUNDARY_TOPIC_MISMATCH",
  FIELD_REMOVED: "BOUNDARY_FIELD_REMOVED",
  FIELD_TYPE_DRIFT: "BOUNDARY_FIELD_TYPE_DRIFT",
  ADDITIVE_FIELD: "BOUNDARY_ADDITIVE_FIELD",
  API_VERSION_INCOMPATIBLE: "BOUNDARY_API_VERSION_INCOMPATIBLE",
  PASSPHRASE_MISMATCH: "BOUNDARY_PASSPHRASE_MISMATCH",
  CONTRACT_ID_DRIFT: "BOUNDARY_CONTRACT_ID_DRIFT",
  INVALID_CONTRACT_ID: "BOUNDARY_INVALID_CONTRACT_ID",
  PROTOCOL_VERSION_DRIFT: "BOUNDARY_PROTOCOL_VERSION_DRIFT",
  MISSING_IDEMPOTENCY_KEY: "BOUNDARY_MISSING_IDEMPOTENCY_KEY",
  UNBOUNDED_RETRY_POLICY: "BOUNDARY_UNBOUNDED_RETRY_POLICY",
  DUPLICATE_BOUNDARY_ID: "BOUNDARY_DUPLICATE_ID",
  BOUNDARY_PROBE_UNAVAILABLE: "BOUNDARY_PROBE_UNAVAILABLE",
  UNAUTHORIZED: "BOUNDARY_DRIFT_UNAUTHORIZED",
  ROLLBACK_UNAVAILABLE: "BOUNDARY_BASELINE_ROLLBACK_UNAVAILABLE",
});

export class BoundaryDriftAuthorizationError extends Error {
  constructor(message) {
    super(message);
    this.name = "BoundaryDriftAuthorizationError";
    this.code = DRIFT_CODES.UNAUTHORIZED;
    this.statusCode = 403;
  }
}

export class BoundaryDriftError extends Error {
  constructor(message, code = DRIFT_CODES.ROLLBACK_UNAVAILABLE, statusCode = 400) {
    super(message);
    this.name = "BoundaryDriftError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

const CHECK_ROLES = new Set(["admin", "release_manager", "service", "auditor"]);
const BASELINE_WRITE_ROLES = new Set(["admin", "release_manager"]);

function authorizeActor(actor, allowedRoles, requiredScope) {
  if (!actor || typeof actor.id !== "string" || !actor.id.trim()) {
    throw new BoundaryDriftAuthorizationError("Authenticated actor is required.");
  }
  const role = typeof actor.role === "string" ? actor.role.toLowerCase() : "";
  const hasScope = Array.isArray(actor.scopes) && actor.scopes.includes(requiredScope);
  if (!allowedRoles.has(role) && !hasScope) {
    throw new BoundaryDriftAuthorizationError(
      `Actor '${actor.id}' with role '${role || "none"}' lacks permission (${requiredScope}).`,
    );
  }
}

function parseSemver(version) {
  if (typeof version !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function isPlaceholderContractId(value) {
  return typeof value === "string" && (value === "" || /PLACEHOLDER|YOUR_|CHANGE-ME/i.test(value));
}

// ─── Boundary 1: Soroban Contract Spec <-> Indexer ───────────────────────────

/**
 * Compares Soroban canonical contract spec (errors + events) against indexer
 * expectations using O(1) Map indexing.
 */
export function checkContractIndexerBoundary({ contractSpec, indexerExpectations }) {
  const drifts = [];
  const boundary = "soroban_contract->backend_indexer";

  const specErrors = contractSpec?.errors ?? {};
  const expectedErrors = indexerExpectations?.errors ?? {};

  for (const [name, expectedCode] of Object.entries(expectedErrors)) {
    if (!Object.prototype.hasOwnProperty.call(specErrors, name)) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.ERROR_CODE_DRIFT,
        severity: "critical",
        breaking: true,
        target: `errors.${name}`,
        expected: expectedCode,
        actual: undefined,
        message: `Contract error '${name}' expected by indexer is missing from canonical spec`,
      });
    } else if (specErrors[name] !== expectedCode) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.ERROR_CODE_DRIFT,
        severity: "critical",
        breaking: true,
        target: `errors.${name}`,
        expected: expectedCode,
        actual: specErrors[name],
        message: `Contract error '${name}' code drifted from ${expectedCode} to ${specErrors[name]}`,
      });
    }
  }

  const specEvents = contractSpec?.events ?? {};
  const expectedEvents = indexerExpectations?.events ?? {};

  for (const [eventKey, expectedEvent] of Object.entries(expectedEvents)) {
    const actualEvent = specEvents[eventKey];
    if (!actualEvent) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.MISSING_EVENT,
        severity: "critical",
        breaking: true,
        target: `events.${eventKey}`,
        expected: expectedEvent.topics,
        actual: undefined,
        message: `Soroban event '${eventKey}' expected by indexer is missing from contract spec`,
      });
      continue;
    }

    const expectedTopics = JSON.stringify(expectedEvent.topics ?? []);
    const actualTopics = JSON.stringify(actualEvent.topics ?? []);
    if (expectedTopics !== actualTopics) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.TOPIC_MISMATCH,
        severity: "critical",
        breaking: true,
        target: `events.${eventKey}.topics`,
        expected: expectedEvent.topics,
        actual: actualEvent.topics,
        message: `Soroban event '${eventKey}' topic tuple drifted: expected ${expectedTopics}, got ${actualTopics}`,
      });
    }

    const expectedFields = Array.isArray(expectedEvent.data?.fields) ? expectedEvent.data.fields : [];
    const actualFields = Array.isArray(actualEvent.data?.fields) ? actualEvent.data.fields : [];
    const actualByName = new Map(actualFields.map((f) => [f.name, f]));
    const expectedByName = new Map(expectedFields.map((f) => [f.name, f]));

    for (const [fieldName, expField] of expectedByName.entries()) {
      const actField = actualByName.get(fieldName);
      if (!actField) {
        drifts.push({
          boundary,
          code: DRIFT_CODES.FIELD_REMOVED,
          severity: "critical",
          breaking: true,
          target: `events.${eventKey}.data.${fieldName}`,
          expected: expField.type,
          actual: undefined,
          message: `Required event field '${fieldName}' removed from '${eventKey}'`,
        });
      } else if (actField.type !== expField.type) {
        drifts.push({
          boundary,
          code: DRIFT_CODES.FIELD_TYPE_DRIFT,
          severity: "critical",
          breaking: true,
          target: `events.${eventKey}.data.${fieldName}`,
          expected: expField.type,
          actual: actField.type,
          message: `Event field '${fieldName}' type drifted from '${expField.type}' to '${actField.type}'`,
        });
      }
    }

    // Additive fields in contract spec are non-breaking informational findings.
    for (const [fieldName, actField] of actualByName.entries()) {
      if (!expectedByName.has(fieldName)) {
        drifts.push({
          boundary,
          code: DRIFT_CODES.ADDITIVE_FIELD,
          severity: "low",
          breaking: false,
          target: `events.${eventKey}.data.${fieldName}`,
          expected: undefined,
          actual: actField.type,
          message: `Additive event field '${fieldName}' (${actField.type}) added to '${eventKey}' (backward-compatible)`,
        });
      }
    }
  }

  return drifts;
}

// ─── Boundary 2: Backend HTTP API <-> Frontend/Wallet Client ─────────────────

/**
 * Verifies SemVer compatibility and required response field parity between
 * backend API contracts and frontend/wallet client expectations.
 */
export function checkApiClientBoundary({ producerContracts, consumerContracts }) {
  const drifts = [];
  const boundary = "backend_api->frontend_client";

  for (const [contractName, consumer] of Object.entries(consumerContracts ?? {})) {
    const producer = producerContracts?.[contractName];
    if (!producer) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.FIELD_REMOVED,
        severity: "critical",
        breaking: true,
        target: `api.${contractName}`,
        expected: consumer.version,
        actual: undefined,
        message: `API contract '${contractName}' required by frontend is missing on backend`,
      });
      continue;
    }

    const pVer = parseSemver(producer.version);
    const cVer = parseSemver(consumer.version);
    if (!pVer || !cVer || pVer.major !== cVer.major || pVer.minor < cVer.minor) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.API_VERSION_INCOMPATIBLE,
        severity: "critical",
        breaking: true,
        target: `api.${contractName}.version`,
        expected: `>=${consumer.version} (same major)`,
        actual: producer.version,
        message: `API contract '${contractName}' version mismatch: producer=${producer.version}, consumer=${consumer.version}`,
      });
    }

    const producerFields = new Map(Object.entries(producer.fields ?? {}));
    for (const [field, expectedType] of Object.entries(consumer.fields ?? {})) {
      if (!producerFields.has(field)) {
        drifts.push({
          boundary,
          code: DRIFT_CODES.FIELD_REMOVED,
          severity: "critical",
          breaking: true,
          target: `api.${contractName}.${field}`,
          expected: expectedType,
          actual: undefined,
          message: `Field '${field}' expected by client on '${contractName}' was removed from backend response`,
        });
      } else if (producerFields.get(field) !== expectedType) {
        drifts.push({
          boundary,
          code: DRIFT_CODES.FIELD_TYPE_DRIFT,
          severity: "critical",
          breaking: true,
          target: `api.${contractName}.${field}`,
          expected: expectedType,
          actual: producerFields.get(field),
          message: `Field '${field}' on '${contractName}' drifted from '${expectedType}' to '${producerFields.get(field)}'`,
        });
      }
    }
  }

  return drifts;
}

// ─── Boundary 3: Deployment Manifest <-> Runtime Env & Stellar RPC ───────────

/**
 * Checks deployment manifest, runtime env vars, and live Stellar RPC getNetwork
 * parity (passphrase, SEP-0023 contract IDs, protocol version).
 */
export function checkManifestNetworkBoundary({
  manifest,
  runtimeEnv = {},
  rpcNetwork = null,
  allowPlaceholders = false,
  minProtocolVersion = 21,
}) {
  const drifts = [];
  const boundary = "deployment_manifest->stellar_network";

  const networkName = manifest?.network?.name;
  const manifestPassphrase = manifest?.network?.passphrase;
  const canonicalPassphrase = networkName ? STELLAR_NETWORK_PASSPHRASES[networkName] : undefined;

  if (canonicalPassphrase && manifestPassphrase !== canonicalPassphrase) {
    drifts.push({
      boundary,
      code: DRIFT_CODES.PASSPHRASE_MISMATCH,
      severity: "critical",
      breaking: true,
      target: "network.passphrase",
      expected: canonicalPassphrase,
      actual: manifestPassphrase,
      message: `Manifest passphrase does not match official Stellar '${networkName}' passphrase`,
    });
  }

  if (runtimeEnv.NETWORK_PASSPHRASE && manifestPassphrase && runtimeEnv.NETWORK_PASSPHRASE !== manifestPassphrase) {
    drifts.push({
      boundary,
      code: DRIFT_CODES.PASSPHRASE_MISMATCH,
      severity: "critical",
      breaking: true,
      target: "env.NETWORK_PASSPHRASE",
      expected: manifestPassphrase,
      actual: runtimeEnv.NETWORK_PASSPHRASE,
      message: "Backend NETWORK_PASSPHRASE drifted from deployment-manifest.json",
    });
  }

  if (
    runtimeEnv.NEXT_PUBLIC_SOROBAN_NETWORK_PASSPHRASE &&
    manifestPassphrase &&
    runtimeEnv.NEXT_PUBLIC_SOROBAN_NETWORK_PASSPHRASE !== manifestPassphrase
  ) {
    drifts.push({
      boundary,
      code: DRIFT_CODES.PASSPHRASE_MISMATCH,
      severity: "critical",
      breaking: true,
      target: "env.NEXT_PUBLIC_SOROBAN_NETWORK_PASSPHRASE",
      expected: manifestPassphrase,
      actual: runtimeEnv.NEXT_PUBLIC_SOROBAN_NETWORK_PASSPHRASE,
      message: "Frontend NEXT_PUBLIC_SOROBAN_NETWORK_PASSPHRASE drifted from deployment-manifest.json",
    });
  }

  if (rpcNetwork) {
    if (manifestPassphrase && rpcNetwork.passphrase !== manifestPassphrase) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.PASSPHRASE_MISMATCH,
        severity: "critical",
        breaking: true,
        target: "rpc.getNetwork.passphrase",
        expected: manifestPassphrase,
        actual: rpcNetwork.passphrase,
        message: "Live Stellar RPC getNetwork passphrase does not match deployment manifest",
      });
    }
    if (typeof rpcNetwork.protocolVersion === "number" && rpcNetwork.protocolVersion < minProtocolVersion) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.PROTOCOL_VERSION_DRIFT,
        severity: "high",
        breaking: true,
        target: "rpc.getNetwork.protocolVersion",
        expected: `>=${minProtocolVersion}`,
        actual: rpcNetwork.protocolVersion,
        message: `Stellar RPC protocolVersion ${rpcNetwork.protocolVersion} is below minimum ${minProtocolVersion}`,
      });
    }
  }

  const dripPoolId = manifest?.contracts?.dripPool?.contractId;
  const isProd = manifest?.environment === "production" || networkName === "mainnet";
  if (dripPoolId !== undefined) {
    if (isPlaceholderContractId(dripPoolId)) {
      if (isProd || !allowPlaceholders) {
        drifts.push({
          boundary,
          code: DRIFT_CODES.INVALID_CONTRACT_ID,
          severity: "critical",
          breaking: true,
          target: "contracts.dripPool.contractId",
          expected: "Valid SEP-0023 C... contract ID",
          actual: dripPoolId,
          message: "Placeholder or empty dripPool contractId is forbidden",
        });
      }
    } else if (!validateStellarStrKey(dripPoolId, ["contract"]).valid) {
      drifts.push({
        boundary,
        code: DRIFT_CODES.INVALID_CONTRACT_ID,
        severity: "critical",
        breaking: true,
        target: "contracts.dripPool.contractId",
        expected: "Valid SEP-0023 C... contract ID",
        actual: dripPoolId,
        message: "dripPool contractId failed SEP-0023 StrKey CRC16-XModem validation",
      });
    }
  }

  const envContractId = runtimeEnv.NEXT_PUBLIC_DRIP_POOL_CONTRACT_ID;
  if (envContractId && dripPoolId && envContractId !== dripPoolId) {
    drifts.push({
      boundary,
      code: DRIFT_CODES.CONTRACT_ID_DRIFT,
      severity: "critical",
      breaking: true,
      target: "env.NEXT_PUBLIC_DRIP_POOL_CONTRACT_ID",
      expected: dripPoolId,
      actual: envContractId,
      message: "Frontend NEXT_PUBLIC_DRIP_POOL_CONTRACT_ID drifted from deployment manifest",
    });
  }

  return drifts;
}

// ─── Boundary 4: Service Integration Boundary Policies ───────────────────────

/**
 * Validates service-to-service integration boundary declarations for unique IDs,
 * mandatory idempotency keys on mutations, and bounded retries/timeouts.
 */
export function checkIntegrationBoundaryContracts(boundaries = []) {
  const drifts = [];
  const seen = new Set();

  for (const b of boundaries) {
    const id = b?.id ?? "<unnamed>";
    if (seen.has(id)) {
      drifts.push({
        boundary: id,
        code: DRIFT_CODES.DUPLICATE_BOUNDARY_ID,
        severity: "high",
        breaking: true,
        target: `boundaries.${id}`,
        message: `Duplicate integration boundary ID '${id}'`,
      });
    }
    seen.add(id);

    if (b?.requiredForMutation && (!b?.failureMode?.idempotencyKey || !String(b.failureMode.idempotencyKey).trim())) {
      drifts.push({
        boundary: id,
        code: DRIFT_CODES.MISSING_IDEMPOTENCY_KEY,
        severity: "critical",
        breaking: true,
        target: `boundaries.${id}.failureMode.idempotencyKey`,
        message: `Mutating boundary '${id}' must define an idempotencyKey`,
      });
    }

    const maxRetries = b?.failureMode?.maxRetries;
    const timeoutMs = b?.failureMode?.timeoutMs;
    if (
      !Number.isInteger(maxRetries) ||
      maxRetries < 0 ||
      maxRetries > 10 ||
      !Number.isInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 60_000
    ) {
      drifts.push({
        boundary: id,
        code: DRIFT_CODES.UNBOUNDED_RETRY_POLICY,
        severity: "high",
        breaking: true,
        target: `boundaries.${id}.failureMode`,
        expected: "maxRetries in [0..10], timeoutMs in (0..60000]",
        actual: { maxRetries, timeoutMs },
        message: `Boundary '${id}' has unbounded or invalid retry/timeout configuration`,
      });
    }
  }

  return drifts;
}

// ─── Stateful Cross-Boundary Drift Checker (with Retry, Baseline & Rollback) ─

async function executeWithRetry(fn, maxRetries, retryDelayMs) {
  let attempt = 0;
  while (true) {
    try {
      const value = await fn();
      return { value, retriesUsed: attempt };
    } catch (err) {
      if (err?.retryable === true && attempt < maxRetries) {
        attempt += 1;
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs * Math.pow(2, attempt - 1)));
        }
        continue;
      }
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retriesUsed: attempt });
    }
  }
}

export class ServiceBoundaryDriftChecker {
  constructor({ baseline = null, maxRetries = 2, retryDelayMs = 10, nowFn = () => new Date() } = {}) {
    this.baselineVersion = baseline ? 1 : 0;
    this.baseline = baseline ? structuredClone(baseline) : null;
    this.baselineHistory = [];
    this.maxRetries = maxRetries;
    this.retryDelayMs = retryDelayMs;
    this.nowFn = nowFn;
  }

  /**
   * Run cross-service boundary drift checks with RBAC, bounded retries on live
   * snapshot fetchers, and fail-closed reporting.
   */
  async runChecks({
    actor,
    strict = false,
    allowPlaceholders = false,
    contractSpec,
    indexerExpectations,
    producerContracts,
    consumerContracts,
    manifest,
    runtimeEnv,
    rpcNetwork,
    rpcNetworkFetcher = null,
    integrationBoundaries = [],
  }) {
    authorizeActor(actor, CHECK_ROLES, "drift:check");

    const drifts = [];
    let totalRetriesUsed = 0;

    let resolvedRpcNetwork = rpcNetwork ?? null;
    if (!resolvedRpcNetwork && typeof rpcNetworkFetcher === "function") {
      try {
        const res = await executeWithRetry(rpcNetworkFetcher, this.maxRetries, this.retryDelayMs);
        resolvedRpcNetwork = res.value;
        totalRetriesUsed += res.retriesUsed;
      } catch (err) {
        totalRetriesUsed += err?.retriesUsed ?? 0;
        drifts.push({
          boundary: "deployment_manifest->stellar_network",
          code: DRIFT_CODES.BOUNDARY_PROBE_UNAVAILABLE,
          severity: "critical",
          breaking: true,
          target: "rpc.getNetwork",
          message: `Live Stellar RPC getNetwork probe failed closed: ${err.message}`,
        });
      }
    }

    if (contractSpec && indexerExpectations) {
      drifts.push(...checkContractIndexerBoundary({ contractSpec, indexerExpectations }));
    }
    if (producerContracts && consumerContracts) {
      drifts.push(...checkApiClientBoundary({ producerContracts, consumerContracts }));
    }
    if (manifest) {
      drifts.push(
        ...checkManifestNetworkBoundary({
          manifest,
          runtimeEnv,
          rpcNetwork: resolvedRpcNetwork,
          allowPlaceholders,
        }),
      );
    }
    if (integrationBoundaries.length > 0) {
      drifts.push(...checkIntegrationBoundaryContracts(integrationBoundaries));
    }

    const breakingCount = drifts.filter((d) => d.breaking).length;
    const passed = strict ? drifts.length === 0 : breakingCount === 0;
    const reportDigest = createHash("sha256").update(JSON.stringify(drifts)).digest("hex");

    return {
      passed,
      strict,
      baselineVersion: this.baselineVersion,
      actor: { id: actor.id, role: actor.role },
      timestamp: this.nowFn().toISOString(),
      retriesUsed: totalRetriesUsed,
      totalDrifts: drifts.length,
      breakingDrifts: breakingCount,
      reportDigest,
      drifts,
    };
  }

  /** Promote a verified contract baseline (admin / release_manager only). */
  updateBaseline({ actor, baseline, reason = "" }) {
    authorizeActor(actor, BASELINE_WRITE_ROLES, "drift:baseline:write");
    if (!baseline || typeof baseline !== "object") {
      throw new BoundaryDriftError("Valid baseline snapshot object is required.");
    }
    if (this.baseline) {
      this.baselineHistory.push({
        version: this.baselineVersion,
        baseline: structuredClone(this.baseline),
        replacedAt: this.nowFn().toISOString(),
        replacedBy: actor.id,
        reason,
      });
    }
    this.baselineVersion += 1;
    this.baseline = structuredClone(baseline);
    return { baselineVersion: this.baselineVersion, updatedBy: actor.id };
  }

  /** Roll back to the previous verified baseline snapshot. */
  rollbackBaseline({ actor, reason = "rollback bad baseline" }) {
    authorizeActor(actor, BASELINE_WRITE_ROLES, "drift:baseline:write");
    const prev = this.baselineHistory.pop();
    if (!prev) {
      throw new BoundaryDriftError(
        "No previous contract baseline snapshot available for rollback.",
        DRIFT_CODES.ROLLBACK_UNAVAILABLE,
        409,
      );
    }
    this.baseline = prev.baseline;
    this.baselineVersion = prev.version;
    return { rolledBackToVersion: this.baselineVersion, actorId: actor.id, reason };
  }
}
