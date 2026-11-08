// Pure speech-recognition helpers shared by DM voice (useLiveVoice) and group
// voice (useGroups). Framework-free so the logic is unit-testable WITHOUT a DOM.

// Distinct, actionable error taxonomy. `terminal: true` ends the session;
// `retryable` means the user may simply try again.
export const SPEECH_ERRORS = {
  "not-allowed": {
    message: "Microphone permission denied. Enable it for this site in your browser settings.",
    terminal: true,
    retryable: true,
  },
  "service-not-allowed": {
    message: "Speech recognition is not allowed on this device.",
    terminal: true,
    retryable: false,
  },
  "audio-capture": { message: "No microphone was found.", terminal: true, retryable: true },
  "no-speech": { message: "No speech detected. Tap again and speak clearly.", terminal: false, retryable: true },
  network: { message: "Network error during recognition. Check your connection.", terminal: false, retryable: true },
  aborted: { message: "Recognition was stopped.", terminal: false, retryable: true },
  "language-not-supported": {
    message: "Speech recognition does not support your profile language.",
    terminal: true,
    retryable: false,
  },
};

export const classifySpeechError = (code) => {
  const known = SPEECH_ERRORS[code];
  if (known) return { code, ...known };
  return { code: code || "unknown", message: "Recognition error.", terminal: false, retryable: true };
};

// Capability detection. ALWAYS call from an effect/handler (never during SSR
// render) so server output and the first client render agree — no hydration mismatch.
export const detectSpeechRecognition = (w = typeof window !== "undefined" ? window : null) =>
  (w && (w.SpeechRecognition || w.webkitSpeechRecognition)) || null;

export const isSpeechSupported = (w) => Boolean(detectSpeechRecognition(w));

// Startup guard: never double-start a session.
export const canStart = ({ supported, active, starting } = {}) =>
  Boolean(supported) && !active && !starting;

// Stale-callback guard: callbacks from a superseded session are ignored.
export const isCurrentSession = (callbackGen, currentGen) => callbackGen === currentGen;

// Duplicate-final guard: some engines re-emit the same final chunk.
export const isDuplicateFinal = (lastFinal, chunk) => {
  const a = String(lastFinal || "").trim();
  const b = String(chunk || "").trim();
  return Boolean(b) && a.endsWith(b);
};

// Visible control stage machine — matches the existing UI vocabulary so views
// stay compatible, and prevents permanently stuck starting/finalizing.
export const VOICE_STAGE = {
  IDLE: "idle",
  STARTING: "starting",
  LISTENING: "listening",
  STOPPING: "stopping",
  FINALIZING: "finalizing",
  FINAL: "final",
  INTERRUPTED: "interrupted",
  FAILED: "failed",
  // The finalize confirmation deadline elapsed and the authoritative state could
  // NOT be confirmed. This is explicitly NOT a server-side Failed state.
  UNCONFIRMED: "unconfirmed",
};
// Authoritative terminal states — once reached, nothing may override them.
export const TERMINAL_STAGES = new Set([VOICE_STAGE.FINAL, VOICE_STAGE.INTERRUPTED, VOICE_STAGE.FAILED]);

// Backgrounding: hiding the page while recording must stop safely.
export const shouldStopForVisibility = (visibilityState, active) =>
  visibilityState === "hidden" && Boolean(active);

// Bounded recovery windows.
export const ONEND_WATCHDOG_MS = 1500; // finalize even if onend never fires
export const FINALIZE_WATCHDOG_MS = 9000; // never leave finalizing stuck
