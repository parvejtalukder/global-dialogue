// OPT-IN, SANITIZED translation diagnostics (shared by the live/queue paths).
//
// Enabled only when AUDIT_TRACE=1 (same switch as trace.js) and it prints ONLY safe
// identifiers and outcomes: correlation id, session id, revision, attempt id, stage,
// duration and the safe error CODE. It never prints transcripts, translations, provider
// bodies, tokens or credentials - there is no code path here that receives them.
import { traceEnabled } from "./trace.js";
import { azureDiagnostics } from "./azureTranslate.js";
import { isFreeFallbackEnabled } from "./freeTranslate.js";

// NON-SECRET translation readiness, for `/api/health`.
//
// It answers the three questions that actually break translation in production:
//   1. is a provider key configured, and WHICH variable supplied it?
//   2. is the key-less fallback available (so an outage degrades instead of failing)?
//   3. is queue mode on, and is the Redis it needs actually configured?
//
// It exposes environment-variable NAMES, booleans and the endpoint host only - never a key.
export const translationDiagnostics = (env = process.env) => {
  const queueEnabled = env?.TRANSLATION_QUEUE === "1";
  const redisConfigured = Boolean(env?.REDIS_URL);
  return {
    primary: azureDiagnostics(env),
    freeFallback: isFreeFallbackEnabled(env),
    queue: {
      enabled: queueEnabled,
      redisConfigured,
      // Queue mode without Redis silently runs in-process (translationPath.js), which is a
      // SUPPORTED degradation - but an operator should be able to see it.
      ranInProcess: queueEnabled && !redisConfigured,
    },
  };
};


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
