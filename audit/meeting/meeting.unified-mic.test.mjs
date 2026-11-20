// THE ONE UNIFIED, FLOOR-GATED MIC.
//
// A meeting has exactly one microphone control. It drives LiveKit audio publishing AND the
// browser SpeechRecognition transcription; the pure plan below proves the two halves can
// never diverge, and that a member without the floor can never open either.
import assert from "node:assert/strict";
import test from "node:test";

import { resolveUnifiedMic, unifiedMicLabel } from "../../src/lib/client/meeting.js";

test("a listener WITHOUT the floor can never publish audio or transcribe", () => {
  const plan = resolveUnifiedMic({ canSpeak: false, micOn: false });
  assert.equal(plan.allowed, false);
  assert.equal(plan.on, false);
  assert.equal(plan.publish, false);
  assert.equal(plan.transcribe, false);
  assert.match(plan.notice, /floor/i);
});

test("even a stale request from a listener is refused (never audio-without-floor)", () => {
  // micOn comes from LiveKit state; if it is somehow true without the floor, the plan
  // forces BOTH halves off.
  const plan = resolveUnifiedMic({ canSpeak: false, micOn: true });
  assert.equal(plan.on, false);
  assert.equal(plan.publish, false);
  assert.equal(plan.transcribe, false);
});

test("the floor holder with the mic off has both halves ready, not live", () => {
  const plan = resolveUnifiedMic({ canSpeak: true, micOn: false });
  assert.equal(plan.allowed, true);
  assert.equal(plan.on, false);
  assert.equal(plan.publish, false);
  assert.equal(plan.transcribe, false);
  assert.equal(plan.notice, "");
  assert.equal(plan.canToggle, true);
});

test("the floor holder with the mic on publishes AND transcribes together (1:1)", () => {
  const plan = resolveUnifiedMic({ canSpeak: true, micOn: true });
  assert.equal(plan.on, true);
  assert.equal(plan.publish, true);
  assert.equal(plan.transcribe, true);
});

test("publish === transcribe === on in EVERY state combination", () => {
  for (const canSpeak of [false, true]) {
    for (const micOn of [false, true]) {
      const plan = resolveUnifiedMic({ canSpeak, micOn });
      assert.equal(plan.publish, plan.on, `publish must equal on (${canSpeak}/${micOn})`);
      assert.equal(plan.transcribe, plan.on, `transcribe must equal on (${canSpeak}/${micOn})`);
    }
  }
});

test("the single mic button is labelled for its state", () => {
  assert.equal(unifiedMicLabel({ canSpeak: false, micOn: false }), "Muted — hold the floor to speak");
  assert.equal(unifiedMicLabel({ canSpeak: true, micOn: false }), "Unmute & speak");
  assert.equal(unifiedMicLabel({ canSpeak: true, micOn: true }), "Mute & stop transcription");
  // a live mic must always be stoppable, even if the floor was just lost
  assert.equal(unifiedMicLabel({ canSpeak: false, micOn: true }), "Mute & stop transcription");
});
