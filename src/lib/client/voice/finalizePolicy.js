// Confirmation-deadline policy for live finalization (pure; testable offline).
//
// A deadline that elapses WITHOUT an authoritative answer means UNCONFIRMED — it
// must NEVER be reported as a server-side Failed translation. Only the server may
// declare `failed`.
export const FINALIZE_CONFIRM_DEADLINE_MS = 9000;
export const FINALIZE_UNCONFIRMED_CODE = "finalize_unconfirmed";

// Authoritative terminal states that resolve a pending finalization.
export const AUTHORITATIVE_TERMINAL = new Set(["final", "failed", "interrupted", "cancelled"]);

export const resolveConfirmationDeadline = ({ elapsedMs, deadlineMs = FINALIZE_CONFIRM_DEADLINE_MS, authoritativeState }) => {
  // 1. An authoritative answer always wins, whatever the clock says.
  if (authoritativeState === "final") return { kind: "resolved", state: "final", clearError: true };
  if (authoritativeState === "cancelled") return { kind: "resolved", state: "cancelled", clearError: true };
  if (authoritativeState === "failed") return { kind: "authoritative_failed", state: "failed" };
  if (authoritativeState === "interrupted") return { kind: "resolved", state: "interrupted", clearError: false };
  // 2. Still pending and the deadline has NOT elapsed -> keep waiting.
  if (!(Number(elapsedMs) >= Number(deadlineMs))) return { kind: "pending" };
  // 3. Deadline elapsed with no authoritative answer -> UNCONFIRMED (not Failed).
  return { kind: "unconfirmed", code: FINALIZE_UNCONFIRMED_CODE };
};

// A successful authoritative read clears whatever error the deadline produced.
export const shouldClearError = ({ previousCode, result }) =>
  Boolean(previousCode) && Boolean(result && result.clearError);

export const isAuthoritativeTerminal = (state) => AUTHORITATIVE_TERMINAL.has(state);
