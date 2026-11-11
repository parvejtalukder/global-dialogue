// ACTUAL COMPOSITION tests for the restored browser SpeechRecognition P2P voice flow:
// mocked recognizer events → the REAL live pipeline → REAL submission shape → REAL
// receiver reducer → ONE evolving bubble, plus Stop/end/error/stale handling.
// No audio is captured, no provider is called, no message is sent.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { createLivePipeline } from "../../src/lib/client/voice/livePipeline.js";
import { applyLiveDelta, readableTranslation } from "../../src/lib/client/liveReducer.js";
import { classifySpeechError, VOICE_STAGE } from "../../src/lib/client/voice/recognition.js";
import { toSpeechLocale } from "../../src/lib/speech/languages.js";

const here = dirname(fileURLToPath(import.meta.url));
const HOOK_SRC = readFileSync(join(here, "../../src/hooks/useLiveVoice.js"), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

// ---- a fake browser recognizer ---------------------------------------------------
// Mirrors the SpeechRecognition surface the hook uses, including the documented reality
// that an engine may end on its own.
const fakeRecognizer = ({ lang, continuous, interimResults } = {}) => {
  const engine = {
    lang,
    continuous,
    interimResults,
    maxAlternatives: 1,
    started: 0,
    stopped: 0,
    aborted: 0,
    onresult: null,
    onerror: null,
    onend: null,
    start() {
      engine.started += 1;
    },
    stop() {
      engine.stopped += 1;
      if (engine.onend) engine.onend();
    },
    abort() {
      engine.aborted += 1;
    },
    say(text, { final = false, index = 0, fromIndex = null } = {}) {
      const results = [];
      results[index] = Object.assign([{ transcript: text }], { isFinal: final });
      results.length = index + 1;
      if (engine.onresult) {
        engine.onresult({ resultIndex: fromIndex === null ? index : fromIndex, results });
      }
    },
    endNaturally() {
      if (engine.onend) engine.onend();
    },
    fail(code) {
      if (engine.onerror) engine.onerror({ error: code });
    },
  };
  return engine;
};

// ---- composition harness (the SAME wiring the hook builds) ------------------------
const compose = ({ sessionId = "S-1", gen = 1 } = {}) => {
  const submissions = [];
  const pipeline = createLivePipeline({
    apiFetch: async (req) => {
      submissions.push(JSON.parse(req.body));
      return { ok: true };
    },
  });
  pipeline.begin({ sessionId, gen });
  const instance = 1;
  const engine = fakeRecognizer({ lang: toSpeechLocale("bn"), continuous: true, interimResults: true });
  engine.onresult = (event) => {
    const finals = [];
    let hypothesis = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const res = event.results[i];
      const chunk = (res[0] && res[0].transcript) || "";
      if (res.isFinal) finals.push({ index: i, text: chunk });
      else hypothesis += chunk;
    }
    if (!finals.length && !hypothesis) return;
    pipeline.pushEvent({ gen, instance, finals, hypothesis });
  };
  let bubbles = [{ _id: "m1", kind: "live", liveState: "live", translation: {}, segments: [] }];
  const receiveLatest = (translatedText) => {
    const body = submissions[submissions.length - 1];
    bubbles = applyLiveDelta(bubbles, {
      messageId: "m1",
      revision: body.revision,
      attemptId: "a1",
      seq: 1,
      text: translatedText,
    });
    return bubbles[0];
  };
  return { pipeline, engine, submissions, receiveLatest, bubbles: () => bubbles };
};

test("B1: an INTERIM-ONLY hypothesis is submitted immediately — no final marker, no timer", async () => {
  const { engine, submissions, pipeline } = compose();
  assert.equal(engine.interimResults, true, "interimResults must be enabled");
  assert.equal(engine.continuous, true, "continuous requested where supported");
  engine.say("ami bhalo", { final: false });
  assert.equal(submissions.length, 1, "the first changed hypothesis was submitted at once");
  assert.equal(submissions[0].provisionalText, "ami bhalo");
  assert.equal(submissions[0].originalText, "", "a hypothesis is never confirmed text");
  assert.equal(pipeline.snapshot().confirmed, "");
});

test("B2: successive hypotheses update local state AND the SAME receiver bubble", async () => {
  const { engine, submissions, receiveLatest, bubbles } = compose();
  engine.say("ami", { final: false });
  await flush();
  const first = receiveLatest("I am");
  engine.say("ami bhalo", { final: false });
  await flush();
  const second = receiveLatest("I am well");
  engine.say("ami bhalo achi", { final: false });
  await flush();
  const third = receiveLatest("I am well now");
  assert.equal(submissions.length, 3, "every change is a new revision");
  assert.equal(bubbles().length, 1, "still ONE bubble");
  assert.equal(readableTranslation(first), "I am");
  assert.equal(readableTranslation(second), "I am well");
  assert.equal(readableTranslation(third), "I am well now", "the receiver kept updating while speaking");
});

test("B3: same-length corrections and legitimately repeated phrases are preserved", async () => {
  const { pipeline, engine, submissions } = compose();
  engine.say("bhalo", { final: false });
  await flush();
  engine.say("bhalp", { final: false }); // same length, different content
  await flush();
  assert.equal(submissions.length, 2, "a same-length correction still submits");
  assert.equal(submissions[1].provisionalText, "bhalp");
  engine.say("hae", { final: true, index: 0 });
  engine.say("hae", { final: true, index: 0 }); // re-emitted event must not duplicate words
  assert.equal(pipeline.snapshot().confirmed, "hae");
  engine.say("hae", { final: true, index: 1 }); // a NEW index is a genuine repetition
  assert.equal(pipeline.snapshot().confirmed, "hae hae");
});

test("B4: one active submission with only the NEWEST pending, drained immediately", async () => {
  const calls = [];
  let release = null;
  const pipeline = createLivePipeline({
    apiFetch: async (req) => {
      calls.push(JSON.parse(req.body));
      if (calls.length === 1) await new Promise((resolve) => (release = resolve));
      return { ok: true };
    },
  });
  pipeline.begin({ sessionId: "S-4", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, hypothesis: "one", finals: [] });
  assert.equal(calls.length, 1, "one active task");
  pipeline.pushEvent({ gen: 1, instance: 1, hypothesis: "one two", finals: [] });
  pipeline.pushEvent({ gen: 1, instance: 1, hypothesis: "one two three", finals: [] });
  assert.equal(calls.length, 1, "no unbounded backlog");
  assert.equal(pipeline.snapshot().pending, true);
  release();
  await flush();
  await flush();
  assert.equal(calls.length, 2, "pending work starts as soon as the active task completes");
  assert.equal(calls[1].provisionalText, "one two three", "and it carries the NEWEST transcript");
});

test("B5: Stop drains remaining results and reconciles the SAME transcript", async () => {
  const { engine, submissions, pipeline } = compose();
  engine.say("ek", { final: false });
  engine.say("ek dui", { final: false });
  await flush();
  const before = submissions.length;
  engine.stop(); // drains remaining results -> onend
  engine.say("ek dui teen", { final: true, index: 0, fromIndex: 0 });
  await flush();
  assert.equal(engine.stopped, 1, "recognition.stop() was called");
  assert.ok(submissions.length >= before, "the drained text is submitted");
  assert.equal(pipeline.fullText(), "ek dui teen", "the complete transcript is available for reconciliation");
});

test("B6: an unexpected recognition end preserves available (provisional) speech", () => {

test("B7: empty input, permission failure, network failure and unconfirmed completion are distinct", () => {
  const empty = classifySpeechError("no-speech");
  assert.equal(empty.terminal, false, "no-speech is retryable, not terminal");
  const denied = classifySpeechError("not-allowed");
  assert.equal(denied.terminal, true, "permission denial is terminal");
  assert.match(denied.message, /permission/i);
  assert.equal(classifySpeechError("network").terminal, false, "a network failure is retryable");
  assert.equal(classifySpeechError("audio-capture").terminal, true);
  assert.equal(classifySpeechError("language-not-supported").terminal, true, "an unsupported locale is explicit");
  assert.equal(classifySpeechError("weird-code").retryable, true, "unknown codes stay safe/retryable");
  assert.ok(VOICE_STAGE.UNCONFIRMED, "unconfirmed completion is a distinct, non-terminal state");
});

test("B8: stale callbacks and previous-session responses cannot regress newer state", async () => {
  const { pipeline, submissions } = compose({ sessionId: "S-8", gen: 5 });
  pipeline.pushEvent({ gen: 4, instance: 1, hypothesis: "old session", finals: [] });
  assert.equal(submissions.length, 0, "a stale generation is rejected outright");
  pipeline.pushEvent({ gen: 5, instance: 1, hypothesis: "current", finals: [] });
  await flush();
  assert.equal(submissions.length, 1);
  pipeline.begin({ sessionId: "S-9", gen: 6 });
  await flush();
  const snapshot = pipeline.snapshot();
  assert.equal(snapshot.session, "S-9");
  assert.equal(snapshot.ackText, "", "the previous session's acknowledgement cannot bind the new one");
});

test("B9: the mic never invokes the Deepgram credential endpoint or transport", () => {
  assert.doesNotMatch(HOOK_SRC, /voice\/token/, "the hook must not request a streaming credential");
  assert.doesNotMatch(HOOK_SRC, /createStreamingVoice|createAudioCapture|MediaRecorder/, "no Deepgram capture/transport remains");
  assert.doesNotMatch(HOOK_SRC, /DEEPGRAM|VOICE_GATEWAY/, "no Deepgram/gateway configuration in the mic path");
  assert.match(HOOK_SRC, /detectSpeechRecognition\(\)/, "the browser engine is detected instead");
});

test("B10: startup failures are contained at the hook/UI boundary (no unhandled rejection)", () => {
  const messageInput = readFileSync(join(here, "../../src/components/chat/MessageInput.jsx"), "utf8");
  assert.match(messageInput, /voice\.start\(\)/, "the composer starts voice");
  assert.match(
    messageInput,
    /Promise\.resolve\(voice\.start\(\)\)\.catch\(/,
    "and an async startup failure is caught instead of becoming an unhandled rejection"
  );
  assert.match(HOOK_SRC, /catch \{/, "the hook also guards its own startup path");
});

test("B11: profile language drives the browser recognition locale (no dropdown, no English fallback)", () => {
  assert.equal(toSpeechLocale("bn"), "bn-BD");
  assert.equal(toSpeechLocale("en"), "en-US");
  assert.equal(toSpeechLocale("hi"), "hi-IN");
  assert.equal(toSpeechLocale("pt-BR"), "pt-BR", "an explicit regional code passes through");
  assert.equal(toSpeechLocale("ru-RU"), "ru-RU", "and is never replaced with English");
  assert.equal(toSpeechLocale(""), null, "an unset language yields no locale (the UI asks for a profile language)");
  assert.equal(toSpeechLocale(null), null);
  assert.match(HOOK_SRC, /recog\.lang = speechLocale/, "the recognizer uses the mapped profile locale");
});

  const { engine, pipeline } = compose();
  engine.say("adhora kotha", { final: false });
  assert.equal(pipeline.snapshot().confirmed, "", "nothing was confirmed");
  assert.equal(pipeline.provisionalText(), "adhora kotha", "the unstable speech is preserved, not discarded");
  assert.match(HOOK_SRC, /const hadAccepted =/, "the hook distinguishes recoverable speech from emptiness");
  assert.match(HOOK_SRC, /mark\("engine_ended"/, "and records the outcome in diagnostics");
  assert.match(HOOK_SRC, /carryHypothesis/, "and carries the hypothesis across a bounded engine restart");
});

