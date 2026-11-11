// Opt-in SANITIZED diagnostics (NO DOM). Proves text/tokens/session ids are never
// stored and that recording is OFF by default.
import {
  isVoiceDiagnosticsEnabled,
  recordVoiceEvent,
  resetVoiceDiagnostics,
  voiceDiagnosticsSnapshot,
} from "../../src/lib/client/voice/diagnostics.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

const main = () => {
  // ---- OFF by default (no env) ----
  delete process.env.NEXT_PUBLIC_VOICE_DIAGNOSTICS;
  resetVoiceDiagnostics();
  ok("diagnostics are OFF by default", isVoiceDiagnosticsEnabled() === false);
  recordVoiceEvent("stage_a", "code_a", { supported: true });
  ok("nothing is recorded while disabled", voiceDiagnosticsSnapshot().events.length === 0);

  // ---- opt-in via env ----
  process.env.NEXT_PUBLIC_VOICE_DIAGNOSTICS = "1";
  resetVoiceDiagnostics();
  ok("diagnostics enable via NEXT_PUBLIC_VOICE_DIAGNOSTICS", isVoiceDiagnosticsEnabled() === true);
  recordVoiceEvent("listening", null, { supported: true, active: true });
  recordVoiceEvent("error", "not-allowed", { active: false });
  const snap = voiceDiagnosticsSnapshot();
  ok("records stage + error code", snap.events.length === 2 && snap.events[1].stage === "error" && snap.events[1].code === "not-allowed");
  ok("records only allow-listed booleans", snap.events[0].supported === true && snap.events[0].active === true);

  // ---- sanitization: unknown keys are DROPPED ----
  recordVoiceEvent("leak_attempt", null, {
    transcript: "SECRET TEXT",
    token: "SECRET TOKEN",
    sessionId: "SECRET-SID",
    supported: true,
  });
  const leak = voiceDiagnosticsSnapshot().events.at(-1);
  const serialized = JSON.stringify(leak);
  ok("transcript text is never stored", !serialized.includes("SECRET TEXT"));
  ok("token is never stored", !serialized.includes("SECRET TOKEN"));
  ok("session id is never stored", !serialized.includes("SECRET-SID"));
  ok("safe booleans still recorded on a leak attempt", leak.supported === true);

  // ---- bounded ring buffer ----
  for (let i = 0; i < 100; i++) recordVoiceEvent("fill", null, {});
  ok("event buffer is bounded (<= 40)", voiceDiagnosticsSnapshot().events.length <= 40);

  // ---- reset ----
  resetVoiceDiagnostics();
  delete process.env.NEXT_PUBLIC_VOICE_DIAGNOSTICS;
  ok("reset disables + clears", isVoiceDiagnosticsEnabled() === false && voiceDiagnosticsSnapshot().events.length === 0);

  console.log(out.join("\n"));
  console.log(`SUMMARY voice.diagnostics: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
