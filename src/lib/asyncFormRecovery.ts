export interface AsyncFormRecoveryState {
  status: "idle" | "submitting" | "error" | "recovered";
  errorMessage: string | null;
  retryable: boolean;
  attempts: number;
  ariaLive: "polite" | "assertive";
}

export function createInitialFormRecoveryState(): AsyncFormRecoveryState {
  return {
    status: "idle",
    errorMessage: null,
    retryable: false,
    attempts: 0,
    ariaLive: "polite",
  };
}

export function mapAsyncFormError(
  err: unknown,
  attempts: number,
): AsyncFormRecoveryState {
  const message = err instanceof Error ? err.message : "Request failed";
  const unauthorized = /unauthorized|forbidden|403|401/i.test(message);
  return {
    status: "error",
    errorMessage: message,
    retryable: !unauthorized,
    attempts: attempts + 1,
    ariaLive: "assertive",
  };
}

export async function retryAsyncFormSubmit<T>(
  state: AsyncFormRecoveryState,
  submitFn: () => Promise<T>,
): Promise<{ state: AsyncFormRecoveryState; data?: T }> {
  if (!state.retryable && state.status === "error") {
    return { state };
  }
  try {
    const data = await submitFn();
    return {
      state: {
        status: "recovered",
        errorMessage: null,
        retryable: false,
        attempts: state.attempts + 1,
        ariaLive: "polite",
      },
      data,
    };
  } catch (err) {
    return { state: mapAsyncFormError(err, state.attempts) };
  }
}
