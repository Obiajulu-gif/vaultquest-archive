export type ReleaseStatus = "pending" | "released" | "rolled_back";

export interface ReleaseState {
  releaseId: string;
  version: string;
  status: ReleaseStatus;
  attempts: number;
  lastError?: string;
}

export function executeReleaseRollback(
  state: ReleaseState,
  actorRole: "admin" | "operator" | "viewer",
  simulateTransientFailure = false,
): ReleaseState {
  if (actorRole === "viewer") {
    throw new Error("Unauthorized: viewer cannot trigger release rollback");
  }
  if (state.status !== "released") {
    throw new Error(`Invalid rollback state: ${state.status}`);
  }
  if (simulateTransientFailure) {
    return {
      ...state,
      attempts: state.attempts + 1,
      lastError: "Transient rollback timeout",
    };
  }
  return {
    ...state,
    status: "rolled_back",
    attempts: state.attempts + 1,
    lastError: undefined,
  };
}
