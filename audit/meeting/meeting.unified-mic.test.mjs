// THE ONE UNIFIED MIC.
//
// A meeting has exactly one microphone control. In LIVE SHOW mode it drives LiveKit audio
// publishing AND the browser SpeechRecognition transcription together; in a PRE-SHOW LOBBY it
// drives audio only. The persistent floor hand-off was removed by product decision, so any
// joined participant may unmute - and the plans below prove the audio/caption halves still
// cannot diverge.
import assert from "node:assert/strict";
import test from "node:test";

import { resolveUnifiedMic, unifiedMicLabel } from "../../src/lib/client/meeting.js";

test("a joined participant is allowed, but the mic starts off", () => {
  const plan = resolveUnifiedMic({ participant: true, micOn: false });
  assert.equal(plan.allowed, true);
  assert.equal(plan.on, false);
  assert.equal(plan.publish, false);
  assert.equal(plan.transcribe, false);
  assert.equal(plan.notice, "");
});

test("a NON-participant can never publish audio or transcribe", () => {
  const plan = resolveUnifiedMic({ participant: false, micOn: true });
  assert.equal(plan.allowed, false);
  assert.equal(plan.on, false);
  assert.equal(plan.publish, false);
  assert.equal(plan.transcribe, false);
  assert.match(plan.notice, /Join the group/);
});

test("in LIVE SHOW mode the mic publishes AND transcribes together (1:1)", () => {
  const plan = resolveUnifiedMic({ participant: true, micOn: true, officialMode: true });
  assert.equal(plan.on, true);
  assert.equal(plan.publish, true);
  assert.equal(plan.transcribe, true);
});

test("in a PRE-SHOW LOBBY the mic publishes audio WITHOUT transcribing (zero provider cost)", () => {
  const plan = resolveUnifiedMic({ participant: true, micOn: true, officialMode: false });
  assert.equal(plan.on, true);
  assert.equal(plan.publish, true);
  assert.equal(plan.transcribe, false);
  assert.equal(plan.openCall, true);
});

test("publish === transcribe in every LIVE SHOW state combination", () => {
  for (const participant of [false, true]) {
    for (const micOn of [false, true]) {
      const plan = resolveUnifiedMic({ participant, micOn, officialMode: true });
      assert.equal(plan.publish, plan.on, `publish must equal on (${participant}/${micOn})`);
      assert.equal(plan.transcribe, plan.on, `transcribe must equal on (${participant}/${micOn})`);
    }
  }
});

test("the single mic button is labelled for its state", () => {
  assert.equal(unifiedMicLabel({ micOn: false, officialMode: true }), "Unmute & translate");
  assert.equal(unifiedMicLabel({ micOn: true, officialMode: true }), "Mute microphone & captions");
  assert.equal(unifiedMicLabel({ micOn: false, officialMode: false }), "Unmute microphone");
  assert.equal(unifiedMicLabel({ micOn: true, officialMode: false }), "Mute microphone");
});
