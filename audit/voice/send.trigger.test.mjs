// PART 1 - CONTINUOUS STREAMING VOICE-TO-TEXT + SEND/FINALIZATION TRIGGER.
//
// These tests EXECUTE the real hook (src/hooks/useLiveVoice.js) with a React hook runtime, a
// fake SpeechRecognition engine and a stubbed API, and pin the three Part-1 guarantees:
//   1. continuous recognition with interim results, locale from the sender's profile language;
//   2. interim feedback in UI state + ONLY finalized segments accumulated (no duplication,
//      no stale phrase loops);
//   3. Send -> stop capture IMMEDIATELY -> flush/drain pending speech -> LOCK the complete
//      source transcript -> hand it to the translation/submission API.
//
// Run with the alias loader:
//   node --import ./audit/voice/helpers/register.mjs --test audit/voice/send.trigger.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createHookRuntime, installBrowserStubs } from "./helpers/hookRuntime.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
};
const waitFor = async (predicate, { timeoutMs = 3000, stepMs = 10 } = {}) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return true;
};

// Timer probe: any handle still live after a terminal recording is a genuine cleanup leak.
const installTimerProbe = () => {
  const original = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  const live = new Map();
  let seq = 0;
  globalThis.setTimeout = (fn, ms, ...rest) => {
    const handle = original.setTimeout(
      (...args) => {
        live.delete(handle);
        return fn(...args);
      },
      ms,
      ...rest
    );
    live.set(handle, `timeout#${(seq += 1)}(${ms}ms)`);
    return handle;
  };
  globalThis.setInterval = (fn, ms, ...rest) => {
    const handle = original.setInterval(fn, ms, ...rest);
    live.set(handle, `interval#${(seq += 1)}(${ms}ms)`);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    live.delete(handle);
    return original.clearTimeout(handle);
  };
  globalThis.clearInterval = (handle) => {
    live.delete(handle);
    return original.clearInterval(handle);
  };
  return {
    pending: () => Array.from(live.values()),
    restore: () => Object.assign(globalThis, original),
  };
};

// A SpeechRecognition result list is an array of ALTERNATIVES; `isFinal` marks a segment the
// engine has FINALIZED (only those may enter the session buffer).
const interimResults = (transcript) => {
  const result = [{ transcript }];
  result.isFinal = false;
  return Object.assign([result], { length: 1 });
};
const finalResults = (entries) => {
  const list = [];
  let last = 0;
  for (const entry of entries) {
    list[entry.index] = Object.assign([{ transcript: entry.text }], { isFinal: true });
    last = Math.max(last, entry.index);
  }
  return Object.assign(list, { length: last + 1 });
};

// The fake engine hands results over ON THE WAY OUT of stop() - exactly what a real engine
// does when Stop/Send is pressed while a phrase is still being spoken (the "flush" case).
const createEngine = () => {
  const engines = [];
  class FakeSpeechRecognition {
    constructor() {
      this.instanceId = engines.length + 1;
      this.started = 0;
      this.stopped = 0;
      this.aborted = 0;
      this.drain = [];
      engines.push(this);
    }
    start() {
      this.started += 1;
    }
    stop() {
      this.stopped += 1;
      if (this.drain.length && this.onresult) {
        this.onresult({ resultIndex: 0, results: finalResults(this.drain) });
      }
      if (this.onend) this.onend();
    }
    abort() {
      this.aborted += 1;
    }
  }
  return { FakeSpeechRecognition, engines, latest: () => engines[engines.length - 1] };
};

const mountHook = async ({ userLanguage = "bn", sessionDelayMs = 0 } = {}) => {
  installBrowserStubs();
  const probe = installTimerProbe();
  const { FakeSpeechRecognition, engines, latest } = createEngine();
  globalThis.window.SpeechRecognition = FakeSpeechRecognition;
  globalThis.window.webkitSpeechRecognition = FakeSpeechRecognition;

  const calls = [];
  let serverState = "live";
  globalThis.__apiFetchStub = async (path, init = {}) => {
    const method = init.method || "GET";
    calls.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
    // Session creation can be slow: Send may be pressed while it is still in flight.
    if (String(path) === "/messages/live" && method === "POST" && sessionDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, sessionDelayMs));
    }
    if (String(path).endsWith("/finalize") && method === "POST") {
      serverState = "finalizing";
      setTimeout(() => {
        serverState = "final";
      }, 1);
    }
    return { success: true, data: { liveState: serverState } };
  };

  const runtime = createHookRuntime();
  const hookModule = await import("../../src/hooks/useLiveVoice.js");
  const props = { receiverId: "receiver-1", senderLanguage: userLanguage };
  const mounted = runtime.mount(hookModule.default, props);
  const rerender = () => runtime.render(hookModule.default, props).api;
  const finish = () => {
    const pending = probe.pending();
    if (pending.length) console.log(`PENDING after test: ${pending.join(" | ")}`);
    probe.restore();
  };
  return {
    mounted,
    rerender,
    calls,
    latest,
    engines,
    probe,
    finish,
    // Terminal cleanup used by every test: the authoritative answer must release every timer.
    settleTerminal: async () => {
      serverState = "final";
      await waitFor(() => probe.pending().length === 0);
      assert.deepEqual(probe.pending(), [], "no timer outlives a terminal recording");
      finish();
    },
  };
};

const finalizeCalls = (calls) =>
  calls.filter((c) => String(c.path).endsWith("/finalize") && c.method === "POST");
const patchCalls = (calls) =>
  calls.filter((c) => c.method === "PATCH" && String(c.path).includes("/messages/live/"));

test("S1: Send stops capture immediately, DRAINS the pending phrase and hands off the complete transcript", async () => {
  const h = await mountHook();
  await h.mounted.api.start();
  await flush();
  const engine = h.latest();
  // 1) continuous recognition + interim results were requested from the browser engine.
  assert.equal(engine.continuous, true, "continuous recognition is requested");
  assert.equal(engine.interimResults, true, "interim results are requested");
  assert.equal(engine.lang, "bn-BD", "the locale comes from the sender's profile language");

  engine.onresult({ resultIndex: 0, results: interimResults("ami bhalo") });
  await flush();
  const patchesBeforeSend = patchCalls(h.calls).length;
  assert.equal(patchesBeforeSend, 1, "the interim hypothesis is already shared live");

  // The engine is mid-phrase: pressing Send must flush it, not throw it away.
  engine.drain = [{ index: 0, text: "ami bhalo achi" }];
  h.mounted.api.send();
  await settle();

  assert.equal(engine.stopped, 1, "capture was stopped immediately");
  assert.equal(engine.aborted, 0, "stop() is used, never abort() (which would discard the phrase)");

  const finalize = finalizeCalls(h.calls);
  assert.equal(finalize.length, 1, "the locked transcript was handed to the API exactly once");
  assert.equal(
    finalize[0].body.originalText,
    "ami bhalo achi",
    "the DRAINED final phrase is part of the locked source transcript"
  );
  assert.equal(finalize[0].body.provisionalText, "", "and nothing is left behind as provisional");
  assert.equal(
    patchCalls(h.calls).length,
    patchesBeforeSend,
    "no new cumulative submission is started after Send (the final request supersedes it)"
  );
  await h.settleTerminal();
});

test("S2: the transcript is LOCKED - a late recognition result cannot change what was submitted", async () => {
  const h = await mountHook();
  await h.mounted.api.start();
  await flush();
  const engine = h.latest();
  engine.onresult({ resultIndex: 0, results: interimResults("first phrase") });
  await flush();
  engine.drain = [{ index: 0, text: "first phrase confirmed" }];
  h.mounted.api.send();
  await settle();

  const before = finalizeCalls(h.calls);
  assert.equal(before.length, 1);
  const submitted = before[0].body.originalText;
  assert.equal(submitted, "first phrase confirmed");

  // A late callback from the engine (browsers do deliver these after stop()).
  engine.onresult({ resultIndex: 0, results: finalResults([{ index: 0, text: "late words" }]) });
  await flush();
  await settle(3);

  const after = finalizeCalls(h.calls);
  assert.equal(after.length, 1, "no second handoff is ever sent");
  assert.equal(after[0].body.originalText, submitted, "the locked transcript is unchanged");
  assert.equal(patchCalls(h.calls).length, 1, "a locked session accepts no further submissions");
  await h.settleTerminal();
});

test("S3: Send is idempotent (a double press can never double-send)", async () => {
  const h = await mountHook();
  await h.mounted.api.start();
  await flush();
  const engine = h.latest();
  engine.onresult({ resultIndex: 0, results: interimResults("hello once") });
  await flush();
  h.mounted.api.send();
  h.mounted.api.send();
  h.mounted.api.send();
  await settle();
  assert.equal(engine.stopped, 1, "capture is stopped exactly once");
  assert.equal(finalizeCalls(h.calls).length, 1, "and the handoff happens exactly once");
  await h.settleTerminal();
});

test("S4: Send pressed while the session is still being created is honoured (never silently dropped)", async () => {
  const h = await mountHook({ sessionDelayMs: 20 });
  const starting = h.mounted.api.start();
  h.mounted.api.send(); // pressed before the session exists
  await starting;
  await settle(10);

  assert.equal(h.engines.length, 0, "the mic was never opened: there was nothing to record");
  const finalize = finalizeCalls(h.calls);
  assert.equal(finalize.length, 1, "the deferred Send is completed as soon as the session exists");
  assert.equal(finalize[0].body.originalText, "", "nothing was spoken yet");
  await h.settleTerminal();
});

test("S5: interim feedback is live in UI state, and only FINALIZED segments accumulate (no duplication)", async () => {
  const h = await mountHook();
  await h.mounted.api.start();
  await flush();
  const engine = h.latest();

  // Interim results REPLACE each other (a revised hypothesis is not an append).
  engine.onresult({ resultIndex: 0, results: interimResults("ek") });
  await flush();
  engine.onresult({ resultIndex: 0, results: interimResults("ek dui") });
  await flush();
  const observed = h.rerender();
  assert.equal(observed.interim, "ek dui", "the composer's live area shows the changing hypothesis");

  // An unchanged hypothesis is never re-submitted (no request, no timer, no stale loop).
  const beforeRepeat = patchCalls(h.calls).length;
  engine.onresult({ resultIndex: 0, results: interimResults("ek dui") });
  await flush();
  assert.equal(patchCalls(h.calls).length, beforeRepeat, "an unchanged hypothesis is never resent");

  // Only FINALIZED segments enter the session buffer - exactly once, even if re-emitted.
  engine.onresult({ resultIndex: 0, results: finalResults([{ index: 0, text: "ek dui" }]) });
  await flush();
  engine.onresult({ resultIndex: 0, results: finalResults([{ index: 0, text: "ek dui" }]) });
  await flush();
  const confirmed = patchCalls(h.calls);
  const last = confirmed[confirmed.length - 1];
  assert.equal(last.body.originalText, "ek dui", "the finalized segment is the confirmed transcript");
  assert.equal(
    last.body.originalText.split("ek dui").length - 1,
    1,
    "a re-emitted final chunk is never duplicated in the buffer"
  );
  h.mounted.api.send();
  await settle();
  await h.settleTerminal();
});

test("S6: Stop and Send are the SAME handoff path (the two UI affordances cannot diverge)", async () => {
  const h = await mountHook();
  assert.equal(typeof h.mounted.api.send, "function", "the hook exposes the Send trigger");
  assert.equal(h.mounted.api.stop, h.mounted.api.send, "Stop IS Send: one path, one guarantee");
  await h.mounted.api.start();
  await flush();
  h.latest().drain = [{ index: 0, text: "via the mic button" }];
  h.mounted.api.stop();
  await settle();
  const finalize = finalizeCalls(h.calls);
  assert.equal(finalize.length, 1);
  assert.equal(finalize[0].body.originalText, "via the mic button", "the mic's Stop drains the phrase too");
  await h.settleTerminal();
});

test("S7: the composer routes Send to the voice handoff while recording (draft preserved)", () => {
  const source = readFileSync(join(here, "../../src/components/chat/MessageInput.jsx"), "utf8");
  assert.match(source, /const voiceSending = voiceActive \|\| voice\.state === "starting"/);
  assert.match(source, /onSubmit=\{handleComposerSubmit\}/, "Send goes through the voice-aware handler");
  assert.match(source, /voice\.send\(\)/, "and finishes the VOICE message while a recording exists");
  assert.doesNotMatch(source, /onSubmit=\{onSend\}/, "the raw text submit is no longer wired directly");
  // The draft must survive the voice handoff instead of being discarded.
  assert.doesNotMatch(
    source,
    /handleComposerSubmit[\s\S]{0,400}onDraftChange\(""\)/,
    "pressing Send during a recording never clears the typed draft"
  );
});





