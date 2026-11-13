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

// ACTIONABLE MICROPHONE TROUBLESHOOTING.
// We can only report signals we actually receive. The app CANNOT read a physical mute
// key (e.g. an F8 mute LED) and must never claim to: the browser exposes no such state,
// and an empty recognizer result alone proves neither hardware nor code as the cause.
export const MIC_CHECK_HINT =
  "Check your microphone mute key, selected input device, and browser microphone permission.";

// Outcome taxonomy for a finished (or unconfirmed) recording. Kept pure so the exact
// wording and the chosen branch are executable-testable.
export const VOICE_OUTCOME = {
  DELIVERED: "delivered",
  UNCONFIRMED: "unconfirmed",
  NO_RESULTS: "no_results",
  PERMISSION_DENIED: "permission_denied",
  NO_CAPTURE: "no_capture",
  RECOGNITION_FAILED: "recognition_failed",
  TRANSLATION_FAILED: "translation_failed",
};

// `signals` are REAL, available signals only:
//   state            : authoritative live state ("final" | "cancelled" | "failed" | "unconfirmed" | ...)
//   cancelledReason  : server-reported reason ("no_speech" | "interim_only")
//   sends            : how many cumulative revisions this recording actually submitted
//   hasConfirmed     : stable (isFinal) text was recognized
//   hasProvisional   : an unstable hypothesis exists/was preserved
//   errorCode        : last recognizer error code (not-allowed, audio-capture, network, ...)
export const describeVoiceOutcome = ({
  state = "",
  cancelledReason = "",
  sends = 0,
  hasConfirmed = false,
  hasProvisional = false,
  errorCode = "",
} = {}) => {
  if (state === "final") {
    return { code: VOICE_OUTCOME.DELIVERED, message: "", hint: false, actionable: false };
  }
  if (state === "failed") {
    return {
      code: VOICE_OUTCOME.TRANSLATION_FAILED,
      message: "Translation failed. Your speech is saved; press Retry.",
      hint: false,
      actionable: true,
    };
  }
  if (state === "unconfirmed" || cancelledReason === "interim_only" || (hasProvisional && !hasConfirmed)) {
    return {
      code: VOICE_OUTCOME.UNCONFIRMED,
      message:
        "Speech was recognized but never confirmed. It is kept as unconfirmed — press Recheck or record again.",
      hint: false,
      actionable: true,
    };
  }
  // ---- nothing usable was recognized -------------------------------------------
  const base = { code: VOICE_OUTCOME.NO_RESULTS, hint: true, actionable: true };
  if (errorCode === "not-allowed") {
    return { ...base, code: VOICE_OUTCOME.PERMISSION_DENIED, message: SPEECH_ERRORS["not-allowed"].message, hint: false };
  }
  if (errorCode === "audio-capture") {
    return { ...base, code: VOICE_OUTCOME.NO_CAPTURE, message: `${SPEECH_ERRORS["audio-capture"].message} ${MIC_CHECK_HINT}` };
  }
  if (errorCode === "service-not-allowed" || errorCode === "language-not-supported") {
    return { ...base, code: VOICE_OUTCOME.NO_CAPTURE, message: SPEECH_ERRORS[errorCode].message, hint: false };
  }
  if (errorCode === "network") {
    return { ...base, code: VOICE_OUTCOME.RECOGNITION_FAILED, message: `${SPEECH_ERRORS.network.message} ${MIC_CHECK_HINT}` };
  }
  return {
    ...base,
    message: `No speech reached the app. ${MIC_CHECK_HINT}`,
    // `sends > 0` means capture DID produce text that reached the server, so the failure
    // is not "nothing was heard" — say so rather than blaming the microphone.
    ...(sends > 0
      ? { code: VOICE_OUTCOME.RECOGNITION_FAILED, hint: false, message: "Recognition produced no stable text. Try again and speak a little longer." }
      : {}),
  };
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

// ---- TEXT-LEVEL DUPLICATE / OVERLAP HANDLING ----------------------------------------
// Mobile engines (iOS Safari / Android Chrome) do NOT give the stable, continuous,
// monotonic result stream desktop Chromium does:
//   * `continuous = true` is often ignored, so the session ENDS after each utterance and
//     must be restarted inside one recording;
//   * `event.resultIndex` is reset/reused and the SAME phrase is re-delivered as a new
//     final (sometimes under a new index, sometimes after a restart);
//   * the interim hypothesis routinely re-echoes words that are already confirmed.
// Index/instance-keyed bookkeeping cannot see that: the digits change while the WORDS stay
// the same. The helpers below therefore compare CONTENT (word sequences). They are
// conservative: text is only ever trimmed when an incoming chunk literally repeats words
// that already sit at the edge of the accumulated text, so a clean (desktop) stream passes
// through completely unchanged.

export const normalizeVoiceText = (text) => String(text || "").replace(/\s+/g, " ").trim();

export const voiceWords = (text) => {
  const clean = normalizeVoiceText(text);
  return clean ? clean.split(" ") : [];
};

const sameVoiceWord = (a, b) => a.toLowerCase() === b.toLowerCase();

// Longest word overlap between the TAIL of `existing` and the HEAD of `incoming`.
export const overlapWordCount = (existing, incoming) => {
  const left = voiceWords(existing);
  const right = voiceWords(incoming);
  const max = Math.min(left.length, right.length);
  for (let k = max; k > 0; k -= 1) {
    let matches = true;
    for (let i = 0; i < k; i += 1) {
      if (!sameVoiceWord(left[left.length - k + i], right[i])) {
        matches = false;
        break;
      }
    }
    if (matches) return k;
  }
  return 0;
};

// The part of `incoming` that is NOT already the tail of `existing`. Returns "" when
// `incoming` merely re-states words that are already there.
export const trimOverlapPrefix = (existing, incoming) => {
  const incomingText = normalizeVoiceText(incoming);
  if (!incomingText) return "";
  const existingText = normalizeVoiceText(existing);
  if (!existingText) return incomingText;
  const overlap = overlapWordCount(existingText, incomingText);
  if (overlap <= 0) return incomingText;
  return voiceWords(incomingText).slice(overlap).join(" ");
};

// Append text WITHOUT repeating the tail of what is already accumulated. This replaces the
// naive concatenation (accumulated + " " + chunk) that repeated words 2-3 times on mobile.
export const joinWithoutOverlap = (existing, incoming) => {
  const base = normalizeVoiceText(existing);
  const addition = trimOverlapPrefix(base, incoming);
  return [base, addition].filter(Boolean).join(" ");
};

// Duplicate-final guard (the documented name used by BOTH recognizers): a chunk that only
// re-states words already at the end of `lastFinal` is a re-delivery, never new speech.
export const isDuplicateFinal = (lastFinal, chunk) => {
  const candidate = normalizeVoiceText(chunk);
  if (!candidate) return false;
  return trimOverlapPrefix(lastFinal, candidate) === "";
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
