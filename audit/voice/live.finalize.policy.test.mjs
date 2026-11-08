// Confirmation-deadline + recovery policy (PURE; NO network/DOM).
import {
  FINALIZE_CONFIRM_DEADLINE_MS,
  FINALIZE_UNCONFIRMED_CODE,
  isAuthoritativeTerminal,
  resolveConfirmationDeadline,
  shouldClearError,
} from "../../src/lib/client/voice/finalizePolicy.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const main = () => {
  const D = FINALIZE_CONFIRM_DEADLINE_MS;

  // ---- the regression: a pending final must NOT become Failed ---------------
  const at5s = resolveConfirmationDeadline({ elapsedMs: 5000, deadlineMs: D, authoritativeState: null });
  ok("5s in: still pending (not failed)", at5s.kind === "pending");

  const beyond = resolveConfirmationDeadline({ elapsedMs: D + 1000, deadlineMs: D, authoritativeState: null });
  ok("past the deadline WITHOUT an authoritative answer -> UNCONFIRMED", beyond.kind === "unconfirmed");
  ok("the unconfirmed result is NOT reported as failed", beyond.kind !== "authoritative_failed" && beyond.state === undefined);
  ok("it carries an explicit unconfirmed code", beyond.code === FINALIZE_UNCONFIRMED_CODE);
  ok("9 seconds is the confirmation deadline (not a failure deadline)", D === 9000);

  // ---- an authoritative answer always wins, whatever the clock says --------
  const finalNow = resolveConfirmationDeadline({ elapsedMs: D + 60000, deadlineMs: D, authoritativeState: "final" });
  ok("an authoritative Final resolves it even long after the deadline", finalNow.kind === "resolved" && finalNow.state === "final");
  ok("a resolved Final clears the obsolete error", finalNow.clearError === true);

  const cancelled = resolveConfirmationDeadline({ elapsedMs: D + 60000, deadlineMs: D, authoritativeState: "cancelled" });
  ok("an authoritative Cancelled (no speech) resolves it too", cancelled.kind === "resolved" && cancelled.state === "cancelled");

  const realFail = resolveConfirmationDeadline({ elapsedMs: 1000, deadlineMs: D, authoritativeState: "failed" });
  ok("a GENUINE server Failed is still accepted (before the deadline)", realFail.kind === "authoritative_failed");

  const interrupted = resolveConfirmationDeadline({ elapsedMs: 1000, deadlineMs: D, authoritativeState: "interrupted" });
  ok("an authoritative Interrupted is distinct from failed", interrupted.kind === "resolved" && interrupted.state === "interrupted");
  ok("interruption does not claim to clear the error silently", interrupted.clearError === false);

  // ---- error clearing after successful recovery ---------------------------
  ok(
    "a successful recovery clears a previous unconfirmed error",
    shouldClearError({ previousCode: FINALIZE_UNCONFIRMED_CODE, result: finalNow }) === true
  );
  ok(
    "a genuine failure does NOT clear the error",
    shouldClearError({ previousCode: FINALIZE_UNCONFIRMED_CODE, result: realFail }) === false
  );
  ok("no previous error -> nothing to clear", shouldClearError({ previousCode: "", result: finalNow }) === false);

  // ---- terminal state set -------------------------------------------------
  ok("final/cancelled/failed/interrupted are terminal", ["final", "cancelled", "failed", "interrupted"].every((s) => isAuthoritativeTerminal(s)));
  ok("live/finalizing/unconfirmed are NOT terminal", ["live", "finalizing", "unconfirmed"].every((s) => !isAuthoritativeTerminal(s)));

  console.log(out.join("\n"));
  console.log(`SUMMARY voice.finalize.policy: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
