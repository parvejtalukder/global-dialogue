// EVENT-DRIVEN WIRING + RECEIVER RENDERING (executable where possible).
//
// The hook itself cannot be rendered here (no React/DOM runner — a stated gap), so this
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
  pipeline.pushEvent({ gen: 1, finals: [], hypothesis: "আমি ভা" });
  assert.equal(calls.length, 1, "submitted on the FIRST change with no timer");
  // The server translates the cumulative text; the receiver merges that live update.
  const received = mergeOne(
    msg(),
    msg({
      serverVersion: 1,
      transcriptRevision: calls[0].revision,
      transcript: { originalText: "", provisionalText: "আমি ভা" },
      translation: { translatedText: "I am we", revision: calls[0].revision, status: "done", forState: "live", provisional: true },
    })
  );
  assert.equal(readableTranslation(received), "I am we", "one bubble shows the latest translation");
  assert.equal(isProvisionalTranslation(received), true, "and it is labelled Live — may change.");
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

// ---- 2. WIRING INVARIANTS on the REAL hook source -------------------------------
test("W1: the hook is connected to the ONE event-driven pipeline", () => {
  assert.match(HOOK_SRC, /import \{ createLivePipeline \} from "@\/lib\/client\/voice\/livePipeline"/, "the pipeline is imported");
  assert.match(stripComments(HOOK_SRC), /const p = createLivePipeline\(\{/, "the hook constructs it");
  assert.match(stripComments(HOOK_SRC), /beginPipeline\(\{ sessionId: sid, gen \}\)/, "and binds it per recording");
  // The old multi-path senders must be gone: ONE pipeline, not snapshots+previews+segments.
  assert.doesNotMatch(stripComments(HOOK_SRC), /createSegmenter\(/, "no sentence-gate segmenter remains");
  assert.doesNotMatch(stripComments(HOOK_SRC), /composePreview|armPreview|sendPreview/, "no debounced preview path remains");
});

test("W2: EVERY recognition result is handed to the pipeline (isFinal is not a gate)", () => {
  const start = HOOK_SRC.indexOf("recog.onresult = (event) => {");
  const end = HOOK_SRC.indexOf("recog.onerror = (event) => {");
  assert.ok(start !== -1 && end > start);
  const body = stripComments(HOOK_SRC.slice(start, end));
  assert.match(body, /s\.pipeline\.pushEvent\(\{ gen, instance: inst, finals, hypothesis \}\)/, "one push per event, keyed by instance");
  assert.match(body, /if \(res\.isFinal\) finals\.push/, "stable results are collected");
  assert.match(body, /else hypothesis \+= chunk/, "unstable results form a REPLACED hypothesis");
  assert.match(body, /if \(!finals\.length && !hypothesis\) return;/, "an empty event is ignored");
});

test("W3: there is NO fixed sending interval and NO debounce timer", () => {
  const src = stripComments(HOOK_SRC);
  assert.doesNotMatch(src, /UPDATE_INTERVAL_MS|PREVIEW_DEBOUNCE_MS|SEGMENT_PAUSE_MS/, "no interval/debounce/pause constants");
  // The ONLY permitted interval is the bounded authoritative STATUS poll used for
  // finalization recovery — never a periodic transcription sender.
  const intervals = [...src.matchAll(/setInterval\(([^;]*)\)/g)].map((m) => m[1]);
  assert.equal(intervals.length, 1, "exactly one interval exists in the hook");
  assert.match(intervals[0], /tick\(\)/, "and it is the status poll, not a transcription sender");
  assert.doesNotMatch(src, /setTimeout\([^)]*pushEvent/, "submission is never scheduled by a timer");
});

test("W4: Stop and revocation stop pipeline work and never restart the microphone", () => {
  const stopBlock = HOOK_SRC.slice(
    HOOK_SRC.indexOf("const stop = useCallback("),
    HOOK_SRC.indexOf("const interrupt = useCallback(")
  );
  const interruptBlock = HOOK_SRC.slice(
    HOOK_SRC.indexOf("const interrupt = useCallback("),
    HOOK_SRC.indexOf("const start = useCallback(")
  );
  assert.match(stripComments(stopBlock), /s\.pipeline\.stop\(\)/, "Stop halts pipeline work");
  assert.match(stripComments(interruptBlock), /s\.pipeline\.stop\(\)/, "revocation halts pipeline work");
  for (const part of [stopBlock, interruptBlock]) {
    assert.doesNotMatch(stripComments(part), /recog\.start\(\)/, "the mic is never restarted by these paths");
  }
});

test("W5: a natural engine end never interrupts, and preserves accepted speech", () => {
  const onendStart = HOOK_SRC.indexOf("recog.onend = () => {");
  const onendEnd = HOOK_SRC.indexOf("s.recog = recog;");
  const body = stripComments(HOOK_SRC.slice(onendStart, onendEnd));
  assert.match(body, /void finalize\(\)/, "the session is finalized, so the transcript is reconciled");
  assert.doesNotMatch(body, /\/interrupt/, "a natural end never interrupted the session");
  assert.match(body, /hadAccepted/, "empty vs. recoverable speech is distinguished");
  assert.match(body, /mark\("engine_ended", hadAccepted \? "preserved" : "empty"\)/, "and it is visible in diagnostics");
});

test("W6: finalization waits on pending pipeline work with a BOUNDED wait", () => {
  const fin = HOOK_SRC.slice(
    HOOK_SRC.indexOf("const finalize = useCallback("),
    HOOK_SRC.indexOf("const stop = useCallback(")
  );
  assert.match(stripComments(fin), /await settlePipeline\(\)/, "pending work is coordinated");
  assert.match(stripComments(HOOK_SRC), /Promise\.race\(\[p\.settled\(\), new Promise\(\(resolve\) => setTimeout\(resolve, 4000\)\)\]\)/, "bounded (never indefinite)");
  assert.match(stripComments(fin), /s\.pipeline\.fullText\(\)/, "final reconciliation covers the WHOLE transcript");
});

  const legacy = msg({
    liveState: "cancelled",
    cancelledReason: "interim_only",
    preview: { sourceText: "maybe", provisionalRevision: 1, translatedRevision: 1, status: "unconfirmed", translatedText: "সম্ভবত" },
  });
  assert.equal(previewText(legacy), "সম্ভবত", "stored provisional text is not deleted");
  assert.equal(isPreviewUnconfirmed(legacy), true, "and stays labelled unconfirmed");
  assert.equal(readableTranslation(legacy), "", "it is never presented as confirmed recognition");
});

test("R7: interim-only speech renders as UNCONFIRMED — never as 'No speech detected'", () => {
  const spoken = msg({
    liveState: "cancelled",
    cancelledReason: "interim_only",
    transcript: { originalText: "", provisionalText: "আমি বলছি" },
    translation: {
      translatedText: "I am speaking",
      revision: 1,
      status: "done",
      forState: "live",
      provisional: true,
      unconfirmed: true,
    },
  });
  assert.equal(isInterimOnlyCancellation(spoken), true, "the UI can label it unconfirmed");
  assert.equal(readableTranslation(spoken), "I am speaking", "the translation of what was said is still readable");

  // Genuine silence is still a clean no-speech state (unchanged behaviour).
  const silent = msg({ liveState: "cancelled", cancelledReason: "no_speech" });
  assert.equal(isInterimOnlyCancellation(silent), false);
  assert.equal(readableTranslation(silent), "");
});


test("W7: a natural end RESUMES recognition (bounded, visible) but never after Stop/revocation", () => {
  const onendStart = HOOK_SRC.indexOf("recog.onend = () => {");
  const onendEnd = HOOK_SRC.indexOf("s.recog = recog;");
  assert.ok(onendStart !== -1 && onendEnd > onendStart, "the recognizer end handler must exist");
  const body = stripComments(HOOK_SRC.slice(onendStart, onendEnd));
  const natural = body.slice(body.indexOf("if (s.active && !s.terminal)"));
  // Bounded + visible continuation, controlled by this session.
  assert.match(natural, /restarts < MAX_ENGINE_RESTARTS/, "the restart count is bounded");
  assert.match(natural, /!document\.hidden/, "never resumes while the tab is hidden");
  assert.match(natural, /mark\("engine_restart"/, "the resume is visible in diagnostics");
  assert.match(natural, /spawn\(\)/, "recognition is resumed within the same session");
  // Never after an explicit Stop or revocation: those paths finalize and return first.
  const stopping = body.slice(body.indexOf("if (s.stopping)"), body.indexOf("if (s.active && !s.terminal)"));
  assert.match(stopping, /void finalize\(\)/, "an explicit Stop finalizes instead of resuming");
  assert.doesNotMatch(stopping, /spawn\(\)/, "the Stop path never restarts the microphone");
});

test("W8: results are keyed by recognizer INSTANCE so a resumed engine cannot duplicate words", () => {
  const pipelineSrc = readFileSync(join(here, "../../src/lib/client/voice/livePipeline.js"), "utf8");
  assert.match(pipelineSrc, /instance = 0/, "pushEvent accepts a recognizer instance");
  assert.match(pipelineSrc, /`\$\{generation\}:\$\{instance\}:\$\{f\.index\}`/, "identity = (generation, instance, index)");
  assert.match(stripComments(HOOK_SRC), /instance: inst/, "the hook passes the instance");
  assert.match(stripComments(HOOK_SRC), /if \(!s\.active \|\| s\.terminal \|\| s\.stopping/, "the resume re-checks the session before spawning");
});

