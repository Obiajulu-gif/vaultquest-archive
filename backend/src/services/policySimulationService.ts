import {
  BusinessPolicyEngine,
  type BusinessPolicyInput,
  type BusinessPolicyOverrides,
} from "../../../lib/business-policy.js";
import { hasPermission, type Role } from "../../../lib/rbac.js";
import { PolicyDryRunService } from "./policyDryRunService.js";

export interface SimulationCandidateRecord {
  id: string;
  walletAddress?: string;
  input: BusinessPolicyInput;
}

export interface PolicyAffectedPreview {
  id: string;
  walletAddress: string | null;
  rule: BusinessPolicyInput["rule"];
  baselineOutcome: "allow" | "deny" | "noop";
  proposedOutcome: "allow" | "deny" | "noop";
  proposedCode: string;
  reason: string;
}

export type SimulationRiskLevel = "NONE" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";

export interface PolicySimulationReport {
  simulationId: string;
  simulatedAt: string;
  readOnlyVerified: true;
  alreadyProcessed: boolean;
  totalEvaluated: number;
  totalAffected: number;
  affectedWalletCount: number;
  affectedByRule: Record<string, number>;
  riskLevel: SimulationRiskLevel;
  affectedRecords: PolicyAffectedPreview[];
  rollbackConstraints: string[];
}

export class PolicySimulationAuthorizationError extends Error {
  readonly code = "POLICY_SIMULATION_FORBIDDEN";
  constructor(message: string) {
    super(message);
    this.name = "PolicySimulationAuthorizationError";
  }
}

export class PolicySimulationValidationError extends Error {
  readonly code = "POLICY_SIMULATION_INVALID_INPUT";
  constructor(message: string) {
    super(message);
    this.name = "PolicySimulationValidationError";
  }
}

/**
 * Read-only policy simulation comparing baseline vs proposed policy configs
 * with affected-record previews, affected wallet counts, and rollback notes (#1232).
 */
export class PolicySimulationService {
  private readonly dryRun = new PolicyDryRunService();
  private readonly cache = new Map<string, PolicySimulationReport>();

  async simulate(
    actor: { id: string; role: Role },
    ports: {
      fetchCandidates: () => Promise<SimulationCandidateRecord[]>;
    },
    options: {
      baselineOverrides?: BusinessPolicyOverrides;
      proposedOverrides?: BusinessPolicyOverrides;
      limit?: number;
      idempotencyKey?: string;
      maxAttempts?: number;
      now?: Date;
    } = {},
  ): Promise<PolicySimulationReport> {
    if (!actor?.id?.trim() || !hasPermission([actor.role], "admin.audit.write")) {
      throw new PolicySimulationAuthorizationError(
        "Maintainer write permission is required to simulate policy changes",
      );
    }

    const limit = options.limit ?? 500;
    if (!Number.isInteger(limit) || limit < 1 || limit > 5000) {
      throw new PolicySimulationValidationError("limit must be an integer between 1 and 5000");
    }

    const idemKey = options.idempotencyKey?.trim() || null;
    if (idemKey && this.cache.has(idemKey)) {
      return { ...this.cache.get(idemKey)!, alreadyProcessed: true };
    }

    const baselineEngine = new BusinessPolicyEngine(options.baselineOverrides ?? {});
    const proposedEngine = new BusinessPolicyEngine(options.proposedOverrides ?? {});

    const candidates = await this.withRetry(() => ports.fetchCandidates(), Math.max(1, options.maxAttempts ?? 3));
    if (candidates.length > limit) {
      throw new PolicySimulationValidationError(
        `Candidate count (${candidates.length}) exceeds simulation limit (${limit})`,
      );
    }

    const dryRunInputs = candidates.map((c) => ({ id: c.id, input: c.input }));
    const baselineRes = this.dryRun.evaluate(baselineEngine, dryRunInputs, limit);
    const proposedRes = this.dryRun.evaluate(proposedEngine, dryRunInputs, limit);

    const byIdCandidate = new Map(candidates.map((c) => [c.id, c]));
    const baselineById = new Map(baselineRes.records.map((r) => [r.id, r]));

    const affectedRecords: PolicyAffectedPreview[] = [];
    const affectedWallets = new Set<string>();
    const affectedByRule: Record<string, number> = {};

    for (const prop of proposedRes.records) {
      const base = baselineById.get(prop.id);
      if (base && base.outcome === "allow" && prop.outcome !== "allow") {
        const cand = byIdCandidate.get(prop.id);
        const wallet = cand?.walletAddress ?? null;
        if (wallet) affectedWallets.add(wallet);
        affectedByRule[prop.input.rule] = (affectedByRule[prop.input.rule] ?? 0) + 1;
        affectedRecords.push({
          id: prop.id,
          walletAddress: wallet,
          rule: prop.input.rule,
          baselineOutcome: base.outcome,
          proposedOutcome: prop.outcome,
          proposedCode: prop.code,
          reason: prop.message,
        });
      }
    }

    affectedRecords.sort((a, b) => a.id.localeCompare(b.id));

    const totalAffected = affectedRecords.length;
    const riskLevel: SimulationRiskLevel =
      totalAffected === 0
        ? "NONE"
        : totalAffected <= 2
          ? "LOW"
          : totalAffected <= 10
            ? "MEDIUM"
            : totalAffected <= 50
              ? "HIGH"
              : "CRITICAL";

    const rollbackConstraints: string[] = [];
    if (totalAffected > 0) {
      rollbackConstraints.push(
        `${totalAffected} previously allowed operation(s) will be rejected under the proposed policy; preserve grandfathering cutoffs or revert overrides if unintended.`,
      );
    }
    if ((affectedByRule.withdrawal ?? 0) > 0) {
      rollbackConstraints.push(
        "Pending withdrawals are impacted; notify affected depositors or drain in-flight requests before applying.",
      );
    }

    const now = options.now ?? new Date();
    const report: PolicySimulationReport = {
      simulationId: idemKey ?? `sim-${now.getTime()}`,
      simulatedAt: now.toISOString(),
      readOnlyVerified: true,
      alreadyProcessed: false,
      totalEvaluated: candidates.length,
      totalAffected,
      affectedWalletCount: affectedWallets.size,
      affectedByRule,
      riskLevel,
      affectedRecords,
      rollbackConstraints,
    };

    if (idemKey) this.cache.set(idemKey, report);
    return report;
  }

  private async withRetry<T>(fn: () => Promise<T>, maxAttempts: number): Promise<T> {
    let lastErr: unknown;
    for (let i = 1; i <= maxAttempts; i++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }
}
