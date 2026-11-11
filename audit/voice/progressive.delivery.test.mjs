// PROGRESSIVE DELIVERY COMPOSITION: real hook + real pipeline + real client reducer, with
// only the TRANSPORT (apiFetch/socket) and the PROVIDER mocked.
//
//   interim-only recognition -> hook -> createLivePipeline -> HTTP contract
//     -> server document -> liveReducer -> receiver's rendered text
//
// Run: node --import ./audit/voice/helpers/register.mjs --test audit/voice/progressive.delivery.test.mjs
//
// What this proves: a translation reaches RECEIVER STATE before Stop, the newest pending
// revision drains, finalization keeps the SAME bubble, failure/retry transitions render,
// and an HTTP 200 alone is never treated as a successful translation.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";

import { createHookRuntime, installBrowserStubs } from "./helpers/hookRuntime.mjs";
import {
  applyLiveDelta,
  applyLiveMessage,
  deltaTranslation,
  hasReadableTranslation,
  isTranslationFailed,
  liveLabel,
  readableLiveText,
} from "../../src/lib/client/liveReducer.js";
import { validateTranslationOutput } from "../../src/lib/server/translationOutput.js";

const flush = () => new Promise((resolve) => setImmediate(resolve));
const settle = async (turns = 8) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

const COMMITTED = "আমি ভালো আছি।";
const ANALYSIS = "Analyze the Request:\nThe user asks to translate a Bengali sentence.";

// A failing assertion must never leave a live session (and its 180s cap timer) behind.
afterEach(() => {
  globalThis.__voiceHarnessTeardown?.();
  globalThis.__voiceHarnessTeardown = null;
});

const createEngine = () => {
  const engines = [];
  class FakeSpeechRecognition {
    constructor() {
      this.started = 0;
      this.stopped = 0;
      this.aborted = 0;
      engines.push(this);
    }
    start() {
      this.started += 1;
    }
    stop() {
      this.stopped += 1;
      if (this.onend) this.onend();
    }
    abort() {
      this.aborted += 1;
    }
  }
  return { FakeSpeechRecognition, engines };
};

const results = (transcript) => {
  const result = [{ transcript }];
  result.isFinal = false;
  return Object.assign([result], { length: 1 });
};

// A fake SERVER: it keeps ONE live document, and every state it publishes is merged into the
// receiver's client store through the REAL reducer (never a hand-made expectation).
const createHarness = async ({ provider = "ok", patchDelayMs = 0 } = {}) => {
  installBrowserStubs();
  const { FakeSpeechRecognition, engines } = createEngine();
  globalThis.window.SpeechRecognition = FakeSpeechRecognition;
  globalThis.window.webkitSpeechRecognition = FakeSpeechRecognition;

  const requests = [];
  const sessionId = "sess-1";
  const messageId = "msg-1";
  let doc = null;
  let receiver = [];

  const publish = (next) => {
    doc = next;
    receiver = applyLiveMessage(receiver, next);
  };

  // The provider answer, judged by the REAL output contract.
  const providerOutcome = (text) => {
    if (provider === "commentary") {
      const verdict = validateTranslationOutput(ANALYSIS, {
        sourceText: text,
        source: "bn",
        target: "en",
      });
      return { ok: false, code: verdict.code };
    }
    return { ok: true, text: COMMITTED };
  };

  globalThis.__apiFetchStub = async (path, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ path, method, body });

    if (path === "/messages/live" && method === "POST") {
      publish({
        _id: messageId,
        sessionId,
        liveState: "live",
        serverVersion: 1,
        transcriptRevision: 0,
        transcript: { originalText: "" },
        translation: { forState: "live", status: "pending", revision: 0 },
      });
      return { success: true, data: doc };
    }

    if (path.endsWith("/finalize") && method === "POST") {
      const outcome = providerOutcome((doc && doc.transcript && doc.transcript.originalText) || "");
      publish({
        ...doc,
        serverVersion: (doc.serverVersion || 0) + 1,
        liveState: outcome.ok ? "final" : "failed",
        translation: outcome.ok
          ? {
              forState: "final",
              status: "done",
              translatedText: outcome.text,
              revision: doc.transcriptRevision,
            }
          : {
              forState: "final",
              status: "failed",
              errorCode: outcome.code,
              failedRevision: doc.transcriptRevision,
            },
      });
      return { success: true, data: doc };
    }

    if (method === "PATCH" && !path.endsWith("/segment")) {
      if (patchDelayMs) await new Promise((resolve) => setTimeout(resolve, patchDelayMs));
      const revision = Number(body.revision) || 0;
      const source = body.provisionalText || body.originalText || "";
      const outcome = providerOutcome(source);
      publish({
        ...doc,
        serverVersion: (doc.serverVersion || 0) + 1,
        transcriptRevision: revision,
        transcript: { originalText: body.originalText || "" },
        preview: body.provisionalText
          ? { provisionalRevision: revision, status: outcome.ok ? "done" : "failed" }
          : null,
        translation: outcome.ok
          ? {
              forState: "live",
              status: "done",
              translatedText: outcome.text,
              revision,
              provisional: Boolean(body.provisionalText),
            }
          : {
              forState: "live",
              status: "failed",
              errorCode: outcome.code,
              failedRevision: revision,
              provisional: Boolean(body.provisionalText),
            },
      });
      return { success: true, data: doc };
    }

    // Any OTHER write route the hook may use (preview / snapshot / correct) carries the
    // newest source text too, so the same provider model is exercised either way.
    if (method === "PATCH" || method === "POST") {
      const source = body
        ? body.provisionalText || body.originalText || body.segmentText || body.text || ""
        : "";
      if (!source) return { success: true, data: doc };
      const revision = Number(body.revision) || (Number(body.index) + 1) || doc.transcriptRevision;
      const outcome = providerOutcome(source);
      publish({
        ...doc,
        serverVersion: (doc.serverVersion || 0) + 1,
        transcriptRevision: revision,
        transcript: { originalText: body.originalText || source },
        translation: outcome.ok
          ? {
              forState: "live",
              status: "done",
              translatedText: outcome.text,
              revision,
              provisional: true,
            }
          : {
              forState: "live",
              status: "failed",
              errorCode: outcome.code,
              failedRevision: revision,
              provisional: true,
            },
      });
      return { success: true, data: doc };
    }

    return { success: true, data: doc };
  };

  const runtime = createHookRuntime();
  const hookModule = await import("../../src/hooks/useLiveVoice.js");
  const props = { receiverId: "receiver-1", senderLanguage: "bn" };
  const mounted = runtime.mount(hookModule.default, props);
  const rerender = () => runtime.render(hookModule.default, props).api;
  // Guaranteed cleanup even when an assertion fails (a live session keeps its 180s session
  // cap timer armed, which would otherwise hold the test process open).
  globalThis.__voiceHarnessTeardown = () => {
    try {
      mounted.api.interrupt();
    } catch {
      // nothing to clean
    }
  };

  return {
    mounted,
    rerender,
    requests,
    engines,
    latest: () => engines[engines.length - 1],
    receiver: () => receiver,
    bubble: () => receiver[0] || null,
    // The real server-side socket delta for progressive output.
    emitLiveTranslationDelta: (delta) => {
      receiver = applyLiveDelta(receiver, { messageId, ...delta });
    },
    messageId,
    sessionId,
  };
};


// ---- P1: interim-only speech translates BEFORE any final marker ---------------------
test("P1: an interim-only hypothesis reaches the receiver as a translation before Stop", async () => {
  const h = await createHarness();
  await h.mounted.api.start();
  await flush();
  h.latest().onresult({ resultIndex: 0, results: results("ami bhalo") });
  await settle();

  const snapshots = h.requests.filter((r) => r.method === "PATCH" && !r.path.endsWith("/segment"));
  assert.equal(snapshots.length >= 1, true, "the interim hypothesis was submitted");
  assert.equal(snapshots[0].body.provisionalText, "ami bhalo");
  assert.equal(
    h.requests.some((r) => r.path.endsWith("/finalize")),
    false,
    "no finalize happened yet (the sender is still speaking)"
  );

  const bubble = h.bubble();
  assert.equal(readableLiveText(bubble), COMMITTED, "the receiver renders the translation while speaking");
  assert.equal(h.rerender().state, "listening", "the sender is still recording");
  h.mounted.api.stop();
  await settle();
});

// ---- P2: progressive (streamed) output arrives before Stop --------------------------
test("P2: streamed translation output is applied to the SAME bubble before Stop", async () => {
  const h = await createHarness();
  await h.mounted.api.start();
  await flush();
  h.latest().onresult({ resultIndex: 0, results: results("ami") });
  await settle();

  h.emitLiveTranslationDelta({ revision: 5, attemptId: "a1", seq: 1, text: "I am", done: false });
  assert.equal(deltaTranslation(h.bubble()), "I am", "partial output is visible immediately");
  h.emitLiveTranslationDelta({ revision: 5, attemptId: "a1", seq: 2, text: "I am well", done: false });
  assert.equal(deltaTranslation(h.bubble()), "I am well", "the newest partial output wins");
  // An older revision can never regress newer output.
  h.emitLiveTranslationDelta({ revision: 4, attemptId: "a0", seq: 9, text: "stale text", done: false });
  assert.equal(deltaTranslation(h.bubble()), "I am well", "obsolete output never regresses");

  assert.equal(
    h.requests.some((r) => r.path.endsWith("/finalize")),
    false,
    "still nothing finalized: this happened strictly BEFORE Stop"
  );
  h.mounted.api.stop();
  await settle();
});

// ---- P3: the newest pending revision drains ----------------------------------------
test("P3: rapid revisions coalesce and the NEWEST pending revision is the one submitted", async () => {
  const h = await createHarness({ patchDelayMs: 15 });
  await h.mounted.api.start();
  await flush();
  h.latest().onresult({ resultIndex: 0, results: results("ek") });
  await flush();
  h.latest().onresult({ resultIndex: 0, results: results("ek dui") });
  await flush();
  h.latest().onresult({ resultIndex: 0, results: results("ek dui teen") });
  await settle(30);

  const snapshots = h.requests.filter((r) => r.method === "PATCH" && !r.path.endsWith("/segment"));
  const sent = snapshots.map((r) => r.body.provisionalText);
  assert.equal(
    sent.length < 3,
    true,
    `pending revisions coalesce instead of queueing (sent: ${sent.join(" / ")})`
  );
  assert.equal(sent[sent.length - 1], "ek dui teen", "the newest revision is the one that drains");
  const revisions = snapshots.map((r) => r.body.revision);
  assert.deepEqual(
    revisions.slice().sort((a, b) => a - b),
    revisions,
    "revisions are submitted in order (never out of order)"
  );
  h.mounted.api.stop();
  await settle();
});


// ---- P4: finalization keeps the same bubble ----------------------------------------
test("P4: finalize reconciles the SAME bubble instead of creating a new message", async () => {
  const h = await createHarness();
  await h.mounted.api.start();
  await flush();
  h.latest().onresult({ resultIndex: 0, results: results("ami bhalo") });
  await settle();
  const beforeId = h.bubble()._id;

  h.mounted.api.stop();
  await settle(20);
  const after = h.bubble();
  assert.equal(h.receiver().length, 1, "exactly one bubble exists from start to finish");
  assert.equal(after._id, beforeId, "the finalized message is the SAME bubble");
  assert.equal(liveLabel(after.liveState), "Final");
  assert.equal(readableLiveText(after), COMMITTED, "the final translation stays readable");
});

// ---- P5: failure and retry transitions render correctly ----------------------------
test("P5: Failed and the Failed -> Finalizing -> Final retry render through the reducer", () => {
  // serverVersion is the server's monotonic truth (the service $inc's it per transition),
  // and `transcriptRevision` alone cannot tell a failure from a retry.
  let messages = applyLiveMessage([], {
    _id: "m1",
    sessionId: "s1",
    liveState: "finalizing",
    serverVersion: 1,
    transcriptRevision: 3,
    translation: { forState: "final", status: "pending", revision: 3 },
  });
  messages = applyLiveMessage(messages, {
    _id: "m1",
    sessionId: "s1",
    liveState: "failed",
    serverVersion: 2,
    transcriptRevision: 3,
    translation: {
      forState: "final",
      status: "failed",
      errorCode: "provider_truncated",
      // The server never unsets the last durable revision: it records the failure on the
      // SAME revision, which is exactly why the reducer must not let "pending" mask it.
      revision: 3,
      failedRevision: 3,
    },
  });
  assert.equal(liveLabel(messages[0].liveState), "Failed");
  assert.equal(isTranslationFailed(messages[0]), true, "the authoritative failure renders as Failed");
  assert.equal(readableLiveText(messages[0]), "", "a failure never renders as a translation");

  messages = applyLiveMessage(messages, {
    _id: "m1",
    sessionId: "s1",
    liveState: "finalizing",
    serverVersion: 3,
    transcriptRevision: 3,
    translation: messages[0].translation,
  });
  assert.equal(liveLabel(messages[0].liveState), "Finalizing", "the retry transition is visible");
  messages = applyLiveMessage(messages, {
    _id: "m1",
    sessionId: "s1",
    liveState: "final",
    serverVersion: 4,
    transcriptRevision: 3,
    translation: { forState: "final", status: "done", translatedText: COMMITTED, revision: 3 },
  });
  assert.equal(liveLabel(messages[0].liveState), "Final", "the retry reached Final");
  assert.equal(readableLiveText(messages[0]), COMMITTED, "the retried translation is readable");
  assert.equal(isTranslationFailed(messages[0]), false, "the failure state was cleared by the retry");
  assert.equal(messages.length, 1, "a failure and its retry are ONE bubble");
});


// ---- P7: a failed replacement keeps the earlier readable translation ----------------
test("P7: a failed replacement preserves the earlier readable translation and never marks it Final", () => {
  // The server records a failure WITHOUT bumping translation.revision (nothing was
  // replaced), which is exactly why the reducer keeps the earlier readable text.
  let messages = applyLiveMessage([], {
    _id: "m2",
    sessionId: "s2",
    liveState: "live",
    serverVersion: 1,
    transcriptRevision: 5,
    translation: { forState: "live", status: "done", translatedText: "এর আগের অনুবাদ", revision: 5 },
  });
  messages = applyLiveMessage(messages, {
    _id: "m2",
    sessionId: "s2",
    liveState: "failed",
    serverVersion: 2,
    transcriptRevision: 6,
    translation: {
      forState: "final",
      status: "failed",
      errorCode: "provider_reasoning_leak",
      revision: 5,
      failedRevision: 6,
    },
  });
  assert.equal(readableLiveText(messages[0]), "এর আগের অনুবাদ", "the earlier readable translation survives");
  // The failure is surfaced AUTHORITATIVELY by liveState (the server's terminal verdict), so
  // the bubble shows Failed while the earlier readable text is kept instead of being erased.
  assert.equal(liveLabel(messages[0].liveState), "Failed");
  assert.notEqual(liveLabel(messages[0].liveState), "Final", "invalid output is never marked Final");
  assert.equal(messages[0].translatedText, undefined, "no new text is fabricated for the failed attempt");
  assert.equal(
    applyLiveMessage(messages, {
      _id: "m2",
      sessionId: "s2",
      liveState: "failed",
      serverVersion: 3,
      transcriptRevision: 6,
      translation: { forState: "final", status: "failed", errorCode: "provider_truncated", revision: 5 },
    })[0].liveState,
    "failed",
    "the failure remains authoritative (a later payload cannot turn it into Final)"
  );
});

// ---- P6: HTTP 200 is NOT a successful translation ----------------------------------
test("P6: a 200 response without usable provider output renders Failed, not a translation", async () => {
  const h = await createHarness({ provider: "commentary" });
  await h.mounted.api.start();
  await flush();
  h.latest().onresult({ resultIndex: 0, results: results("ami bhalo") });
  await settle();

  const bubble = h.bubble();
  assert.equal(hasReadableTranslation(bubble), false, "commentary is never shown as a translation");
  assert.equal(
    bubble.translation.errorCode,
    "provider_reasoning_leak",
    "the safe failure category is preserved on the document"
  );
  assert.equal(readableLiveText(bubble), "", "no text is fabricated for the receiver");
  h.mounted.api.stop();
  await settle(20);
  assert.equal(liveLabel(h.bubble().liveState), "Failed", "the finalized attempt is Failed, not Final");
  assert.equal(isTranslationFailed(h.bubble()), true);
});
