// Opt-in timing instrumentation. Default OFF (enable with AUDIT_TRACE=1).
// Logs only: trace id, span name, and stage durations. It NEVER logs message
// content, tokens, credentials, or personal data. Importing this module has no
// side effects and does nothing while disabled, so production behaviour is
// unchanged when AUDIT_TRACE is unset. A shared id may be passed so that a
// request span and its background translation span correlate.
const nowMs = () => globalThis.performance?.now?.() ?? Date.now();
const ENABLED = process.env.AUDIT_TRACE === "1";

let seq = 0;

export const traceEnabled = () => ENABLED;

export const newTraceId = () =>
  `${Date.now().toString(36)}-${(++seq).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export const startTrace = (name, id) => {
  const tid = ENABLED ? id || newTraceId() : "off";
  const t0 = nowMs();
  const marks = {};
  return {
    id: tid,
    mark(stage) {
      if (ENABLED) marks[stage] = +(nowMs() - t0).toFixed(1);
    },
    end() {
      if (!ENABLED) return;
      const body = Object.entries(marks)
        .map(([k, v]) => `${k}=${v}ms`)
        .join(" ");
      console.log(`[trace ${tid}] ${name} ${body}`);
    },
  };
};
