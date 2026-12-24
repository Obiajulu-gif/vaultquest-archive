export interface SimulationRecordInput {
  id: string;
  amount: number;
}

export interface PolicyThresholds {
  maxDeposit: number;
}

export interface AffectedRecordPreview {
  id: string;
  beforeAllowed: boolean;
  afterAllowed: boolean;
  changed: boolean;
  reason: string;
}

export interface PolicySimulationResult {
  totalEvaluated: number;
  affectedCount: number;
  previews: AffectedRecordPreview[];
}

export function simulatePolicyChange(
  actor: { hasPermission: boolean },
  current: PolicyThresholds,
  proposed: PolicyThresholds,
  records: SimulationRecordInput[],
): PolicySimulationResult {
  if (!actor.hasPermission) {
    throw new Error("Forbidden: policy simulation requires audit permission");
  }
  if (proposed.maxDeposit < 0 || !Number.isFinite(proposed.maxDeposit)) {
    throw new Error("Invalid proposed maxDeposit threshold");
  }

  const previews: AffectedRecordPreview[] = records.map((record) => {
    const beforeAllowed = record.amount <= current.maxDeposit;
    const afterAllowed = record.amount <= proposed.maxDeposit;
    const changed = beforeAllowed !== afterAllowed;
    return {
      id: record.id,
      beforeAllowed,
      afterAllowed,
      changed,
      reason: changed
        ? afterAllowed
          ? "Newly allowed under proposed maxDeposit"
          : "Newly denied under proposed maxDeposit"
        : "Unchanged",
    };
  });

  return {
    totalEvaluated: records.length,
    affectedCount: previews.filter((p) => p.changed).length,
    previews,
  };
}
