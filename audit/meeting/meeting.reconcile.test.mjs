// HARDENING (part 1): abort / rollback / device-conflict reconciliation of the unified mic.
import assert from "node:assert/strict";
import test from "node:test";

import {
  UNIFIED_MIC_START_TIMEOUT_MS,
  reconcileUnifiedMic,
} from "../../src/lib/client/meeting.js";

test("audio live with NO transcript and no start in flight is always rolled back", () => {
  for (const starting of [false, true]) {
    for (const speaking of [false, true]) {
      const plan = reconcileUnifiedMic({ micOn: true, speaking, starting });
      // Only an in-flight start OR a live transcript keeps the mic open.
      assert.equal(
        plan.closeMic,
        !starting && !speaking,
        `unexpected close decision (speaking=${speaking}, starting=${starting})`
      );
    }
  }
});

test("a start in flight is NOT treated as an abandoned mic", () => {
  const plan = reconcileUnifiedMic({ canSpeak: true, micOn: true, speaking: false, starting: true });
  assert.equal(plan.closeMic, false);
});

test("a start that never produced a transcript is rolled back", () => {
  // The watchdog clears `starting`; `speaking` is still false → the mic must close.
  const plan = reconcileUnifiedMic({ canSpeak: true, micOn: true, speaking: false, starting: false });
  assert.equal(plan.closeMic, true);
});

test("a healthy live mic is left alone", () => {
  const plan = reconcileUnifiedMic({ canSpeak: true, micOn: true, speaking: true, starting: false });
  assert.deepEqual(plan, { closeMic: false, stopTranscription: false });
});

test("a device conflict (audio gone, transcript running) stops the transcript", () => {
  const plan = reconcileUnifiedMic({
    canSpeak: true,
    micOn: false,
    speaking: true,
    starting: false,
    ownsMic: true,
  });
  assert.equal(plan.stopTranscription, true);
});

test("a transcription started from the chat footer is NOT killed by the panel", () => {
  const plan = reconcileUnifiedMic({
    canSpeak: true,
    micOn: false,
    speaking: true,
    ownsMic: false,
  });
  assert.equal(plan.stopTranscription, false);
});

test("everything off is a no-op", () => {
  assert.deepEqual(reconcileUnifiedMic({}), { closeMic: false, stopTranscription: false });
});

test("the start watchdog is a bounded, human-scale window", () => {
  assert.equal(Number.isFinite(UNIFIED_MIC_START_TIMEOUT_MS), true);
  assert.ok(UNIFIED_MIC_START_TIMEOUT_MS >= 2000 && UNIFIED_MIC_START_TIMEOUT_MS <= 15000);
});
