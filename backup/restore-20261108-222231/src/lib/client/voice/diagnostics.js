// Opt-in, SANITIZED voice diagnostics. Records ONLY a stage name, a stable error
// code, and a few booleans. It NEVER records audio, transcript content, tokens,
// session ids, or credentials — unknown info keys are dropped.
const MAX_EVENTS = 40;
const ALLOWED_BOOL_KEYS = ["supported", "active", "socketConnected", "hasSession", "localeReady", "stopped"];
let events = [];
let enabled = false;
let resolved = false;

export const isVoiceDiagnosticsEnabled = () => {
  if (resolved) return enabled;
  resolved = true;
  try {
    if (typeof process !== "undefined" && process.env.NEXT_PUBLIC_VOICE_DIAGNOSTICS === "1") {
      enabled = true;
    } else if (typeof window !== "undefined" && window.localStorage?.getItem("voiceDiag") === "1") {
      enabled = true;
    }
  } catch {
    // storage/env unavailable -> diagnostics stay off
  }
  return enabled;
};

export const resetVoiceDiagnostics = () => {
  events = [];
  enabled = false;
  resolved = false;
};

const sanitizeInfo = (info = {}) => {
  const safe = {};
  for (const key of ALLOWED_BOOL_KEYS) {
    if (typeof info[key] === "boolean") safe[key] = info[key];
  }
  return safe;
};

export const recordVoiceEvent = (stage, code = null, info = {}) => {
  if (!isVoiceDiagnosticsEnabled()) return;
  const event = {
    t: Date.now(),
    stage: String(stage || ""),
    code: code ? String(code) : null,
    ...sanitizeInfo(info),
  };
  events.push(event);
  if (events.length > MAX_EVENTS) events.shift();
  try {
    // Sanitized only: stage + code + booleans. No text/tokens ever.
    console.info("[voice]", event.stage, event.code || "", sanitizeInfo(info));
  } catch {
    // console unavailable -> ignore
  }
};

export const voiceDiagnosticsSnapshot = () => ({
  enabled: isVoiceDiagnosticsEnabled(),
  events: events.map((e) => ({ ...e })),
});
