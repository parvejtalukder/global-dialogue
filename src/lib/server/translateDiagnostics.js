// OPT-IN, SANITIZED translation diagnostics (shared by the live/queue paths).
//
// Enabled only when AUDIT_TRACE=1 (same switch as trace.js) and it prints ONLY safe
// identifiers and outcomes: correlation id, session id, revision, attempt id, stage,
// duration and the safe error CODE. It never prints transcripts, translations, provider
// bodies, tokens or credentials - there is no code path here that receives them.
import { traceEnabled } from "./trace.js";

const safeId = (value) => {
  if (value === null || value === undefined || value === "") return "none";
  return String(value);
};

const safeNumber = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

export const logTranslationOutcome = ({
  correlationId,
  sessionId,
  revision,
  forState,
  attemptId,
  stage,
  durationMs,
  code,
  streamed,
  persisted,
} = {}) => {
  if (!traceEnabled()) return false;
  const parts = [
    `stage=${safeId(stage)}`,
    `corr=${safeId(correlationId)}`,
    `session=${safeId(sessionId)}`,
    `revision=${safeNumber(revision)}`,
    `for=${safeId(forState)}`,
    `attempt=${safeId(attemptId)}`,
    `streamed=${Boolean(streamed)}`,
    `durationMs=${Math.round(safeNumber(durationMs))}`,
    `code=${safeId(code || "ok")}`,
  ];
  if (persisted !== undefined) parts.push(`persisted=${Boolean(persisted)}`);
  console.log(`[translate] ${parts.join(" ")}`);
  return true;
};
