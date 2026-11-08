// Pure speech-recognition helpers (NO DOM, NO network). Distinguishes the five
// failure modes, guards double-start, stale callbacks, and duplicate results.
import {
  FINALIZE_WATCHDOG_MS,
  ONEND_WATCHDOG_MS,
  TERMINAL_STAGES,
  VOICE_STAGE,
  canStart,
  classifySpeechError,
  detectSpeechRecognition,
  isCurrentSession,
  isDuplicateFinal,
  isSpeechSupported,
  shouldStopForVisibility,
} from "../../src/lib/client/voice/recognition.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// ---- distinct, actionable failure handling ----
const perm = classifySpeechError("not-allowed");
ok("permission denial: terminal, retryable, own message", perm.terminal === true && perm.retryable === true && /permission/i.test(perm.message));
const unsup = classifySpeechError("service-not-allowed");
ok("unsupported service: terminal, NOT retryable", unsup.terminal === true && unsup.retryable === false);
const noSpeech = classifySpeechError("no-speech");
ok("no speech: NON-terminal, retryable", noSpeech.terminal === false && noSpeech.retryable === true);
const net = classifySpeechError("network");
ok("recognition-network failure: NON-terminal, retryable", net.terminal === false && net.retryable === true);
const audio = classifySpeechError("audio-capture");
ok("startup failure (audio-capture): terminal", audio.terminal === true);
ok(
  "each failure mode has a DISTINCT message",
  new Set(["not-allowed", "service-not-allowed", "audio-capture", "no-speech", "network"].map((c) => classifySpeechError(c).message)).size === 5
);
ok("unknown code -> safe non-terminal error", classifySpeechError("weird").terminal === false);

// ---- capability detection (safe to call post-mount; no SSR dependency) ----
ok("detect returns SpeechRecognition when present", typeof detectSpeechRecognition({ SpeechRecognition: function () {} }) === "function");
ok("detect falls back to webkitSpeechRecognition", typeof detectSpeechRecognition({ webkitSpeechRecognition: function () {} }) === "function");
ok("detect returns null without a window (SSR-safe)", detectSpeechRecognition(null) === null);
ok("isSpeechSupported is false when absent", isSpeechSupported({}) === false);

// ---- startup guard (prevent double-start) ----
ok("cannot start when unsupported", canStart({ supported: false, active: false, starting: false }) === false);
ok("can start when supported + idle", canStart({ supported: true, active: false, starting: false }) === true);
ok("cannot start while starting (double-start blocked)", canStart({ supported: true, active: false, starting: true }) === false);
ok("cannot start while already active", canStart({ supported: true, active: true, starting: false }) === false);

// ---- stale callback guard (prior session) ----
ok("callback from superseded session is ignored", isCurrentSession(1, 2) === false);
ok("callback from current session is accepted", isCurrentSession(2, 2) === true);

// ---- duplicate recognition results ----
ok("repeated final chunk is a duplicate", isDuplicateFinal("hello world", "world") === true);
ok("a fresh final chunk is not a duplicate", isDuplicateFinal("hello", "world") === false);
ok("an empty chunk is never a duplicate (skipped)", isDuplicateFinal("hello", "") === false);

// ---- backgrounding / interruptions ----
ok("hiding the page while recording requests a stop", shouldStopForVisibility("hidden", true) === true);
ok("hiding the page while idle does nothing", shouldStopForVisibility("hidden", false) === false);

// ---- stage machine + bounded recovery ----
ok(
  "terminal stages are final/interrupted/failed (not finalizing)",
  TERMINAL_STAGES.has("final") && TERMINAL_STAGES.has("interrupted") && TERMINAL_STAGES.has("failed") && !TERMINAL_STAGES.has("finalizing")
);
ok("stage vocabulary matches the UI", VOICE_STAGE.LISTENING === "listening" && VOICE_STAGE.FINALIZING === "finalizing" && VOICE_STAGE.IDLE === "idle");
ok("bounded recovery windows set (finalize > onend)", ONEND_WATCHDOG_MS > 0 && FINALIZE_WATCHDOG_MS > ONEND_WATCHDOG_MS);

console.log(out.join("\n"));
console.log(`SUMMARY voice.recognition: N=${pass + fail} pass=${pass} fail=${fail}`);
process.exit(fail === 0 ? 0 : 1);
