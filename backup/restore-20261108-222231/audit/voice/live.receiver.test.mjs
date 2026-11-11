// EVENT-DRIVEN WIRING + RECEIVER RENDERING (executable where possible).
//
// The hook itself cannot be rendered here (no React/DOM runner â€” a stated gap), so this
// file is deliberately split:
//   1. EXECUTED behaviour: the pipeline + the receiver reducer (the parts that decide
//      what is submitted and what the receiver shows).
//   2. A SMALL set of wiring invariants read from the REAL hook source, used only to
//      prove the hook is actually connected to the pipeline (no mirrored handler, no
//      interval, no debounce, no restart after Stop).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { createLivePipeline } from "../../src/lib/client/voice/livePipeline.js";
import {
  mergeOne,
  readableTranslation,
  isInterimOnlyCancellation,
  isProvisionalTranslation,
  previewText,
  isPreviewUnconfirmed,
} from "../../src/lib/client/liveReducer.js";

const here = dirname(fileURLToPath(import.meta.url));
const HOOK_SRC = readFileSync(join(here, "../../src/hooks/useLiveVoice.js"), "utf8");
const stripComments = (src) =>
  src
    .split(/\r?\n/)
    .map((line) => line.replace(/\/\/.*$/, ""))
    .join("\n");

const msg = (over = {}) => ({
  _id: "m1",
  kind: "live",
  liveState: "live",
  serverVersion: 1,
  transcriptRevision: 0,
  transcript: { originalText: "" },
  translation: { translatedText: null, revision: 0, status: "idle" },
  segments: [],
  preview: null,
  ...over,
});

// ---- 1. EXECUTED: event-driven pipeline -> receiver rendering -------------------
test("R1: an interim-only change reaches the receiver's bubble BEFORE any isFinal", async () => {
  const calls = [];
  const pipeline = createLivePipeline({
    apiFetch: async (req) => {
      calls.push(JSON.parse(req.body));
      return { ok: true };
    },
  });
  pipeline.begin({ sessionId: "S1", gen: 1 });
  pipeline.pushEvent({ gen: 1, finals: [], hypothesis: "à¦†à¦®à¦¿ à¦­à¦¾" });
  assert.equal(calls.length, 1, "submitted on the FIRST change with no timer");
  // The server translates the cumulative text; the receiver merges that live update.
  const received = mergeOne(
    msg(),
    msg({
      serverVersion: 1,
      transcriptRevision: calls[0].revision,
      transcript: { originalText: "", provisionalText: "à¦†à¦®à¦¿ à¦­à¦¾" },
      translation: { translatedText: "I am we", revision: calls[0].revision, status: "done", forState: "live", provisional: true },
    })
  );
  assert.equal(readableTranslation(received), "I am we", "one bubble shows the latest translation");
  assert.equal(isProvisionalTranslation(received), true, "and it is labelled Live â€” may change.");
});

test("R2: a changed translation REPLACES the previous one in the SAME bubble", () => {
  const first = msg({
    serverVersion: 1,
    serverVersionNum: 1,
    translation: { translatedText: "I am", revision: 1, status: "done", forState: "live", provisional: true },
  });
  const second = mergeOne(
    { ...first, serverVersion: 1 },
    msg({
      serverVersion: 2,
      transcriptRevision: 2,
      translation: { translatedText: "I am well", revision: 2, status: "done", forState: "live", provisional: true },
    })
  );
  assert.equal(readableTranslation(second), "I am well");
  assert.equal(second._id, first._id, "still ONE bubble (never a new message per hypothesis)");
});

test("R3: an obsolete live translation cannot regress the bubble", () => {
  const cur = msg({
    serverVersion: 5,
    translation: { translatedText: "newest", revision: 5, status: "done", forState: "live" },
  });
  const stale = msg({
    serverVersion: 4,
    translation: { translatedText: "older", revision: 4, status: "done", forState: "live" },
  });
  assert.equal(readableTranslation(mergeOne(cur, stale)), "newest");
});

test("R4: the Final translation supersedes every live revision", () => {
  const live = msg({
    serverVersion: 3,
    translation: { translatedText: "live draft", revision: 3, status: "done", forState: "live", provisional: true },
  });
  const finalDoc = msg({
    serverVersion: 4,
    liveState: "final",
    translation: { translatedText: "final text", revision: 4, status: "done", forState: "final" },
  });
  const merged = mergeOne(live, finalDoc);
  assert.equal(readableTranslation(merged), "final text");
  assert.equal(isProvisionalTranslation(merged), false, "no live label on the final translation");
});

test("R5: a live translation that is still being replaced keeps the previous text visible", () => {
  const m = msg({
    translation: { translatedText: "previous", revision: 4, status: "pending", forState: "live", provisional: true },
  });
  assert.equal(readableTranslation(m), "previous", "prior readable text is preserved while updating");
});

test("R6: legacy provisional/`unconfirmed` records from stored history still render", () => {
  const legacy = msg({
    liveState: "cancelled",
    cancelledReason: "interim_only",
    preview: {
      sourceText: "maybe",
      provisionalRevision: 1,
      translatedRevision: 1,
      status: "unconfirmed",
      translatedText: "সম্ভবত",
    },
  });
  assert.equal(previewText(legacy), "সম্ভবত", "stored provisional text is not deleted");
  assert.equal(isPreviewUnconfirmed(legacy), true, "and stays labelled unconfirmed");
  assert.equal(readableTranslation(legacy), "", "it is never presented as confirmed recognition");
});

// ---- 2. WIRING INVARIANTS on the REAL hook source -------------------------------
// ---- WIRING INVARIANTS (updated for the Deepgram streaming runtime) --------------
test("W1: the P2P runtime is the streaming transport, not browser SpeechRecognition", () => {
  assert.match(HOOK_SRC, /createStreamingVoice\(/, "the hook composes the streaming runtime");
  assert.match(HOOK_SRC, /createAudioCapture/, "capture comes from the streaming capture adapter");
  assert.doesNotMatch(HOOK_SRC, /recog\.onend/, "the browser recognizer end-handler is gone from P2P");
  assert.doesNotMatch(HOOK_SRC, /new Ctor\(\)/, "no browser recognizer is constructed for P2P");
});

test("W2: Stop drives the streaming runtime and finalization stays bounded", () => {
  assert.match(HOOK_SRC, /s\.voice\.stop\(\)/, "Stop stops capture and finalizes the provider stream");
  assert.match(HOOK_SRC, /await settlePipeline\(\)/, "finalization waits (bounded) for pending work");
  assert.match(HOOK_SRC, /s\.voice\.mode\(\) === "gateway"/, "reconciliation uses the mode-correct transcript");
  assert.match(HOOK_SRC, /s\.voice\?\.close\?\.\(\)/, "teardown closes the streaming runtime");
});
