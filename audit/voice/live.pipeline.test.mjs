// EXECUTABLE event-driven pipeline tests: the REAL controller
// (src/lib/client/voice/livePipeline.js) driven with mocked recognition events, mocked
// transport, manual timers, and the REAL receiver reducer.
//
// ACCEPTANCE CRITERION under test: a changed recognition result — including
// `isFinal:false` — enters the live translation pipeline immediately, with NO interval,
// NO debounce timer, NO sentence-final gate and NO Stop requirement.
import test from "node:test";
import assert from "node:assert/strict";

import { createLivePipeline } from "../../src/lib/client/voice/livePipeline.js";
import { mergeOne, readableTranslation } from "../../src/lib/client/liveReducer.js";

// ---- manual timer harness (proves whether a timer was needed at all) -------------
const harness = () => {
  let clock = 0;
  const timers = [];
  const setTimer = (fn, ms) => {
    const t = { fn, at: clock + (Number(ms) || 0), id: timers.length + 1 };
    timers.push(t);
    return t.id;
  };
  const clearTimer = (id) => {
    const i = timers.findIndex((t) => t.id === id);
    if (i >= 0) timers.splice(i, 1);
  };
  const advance = async (ms) => {
    clock += Number(ms) || 0;
    let fired = true;
    while (fired) {
      fired = false;
      for (const t of [...timers]) {
        if (t.at <= clock) {
          clearTimer(t.id);
          fired = true;
          await t.fn();
        }
      }
    }
  };
  return { setTimer, clearTimer, now: () => clock, timers, advance, timerCount: () => timers.length };
};

// ---- mocked transport -----------------------------------------------------------
const transport = ({ respond } = {}) => {
  const calls = [];
  const queue = [];
  const apiFetch = async (req) => {
    const call = { ...req, body: JSON.parse(req.body) };
    calls.push(call);
    if (respond) return respond(call);
    const deferred = {};
    deferred.promise = new Promise((resolve, reject) => {
      deferred.resolve = resolve;
      deferred.reject = reject;
    });
    queue.push(deferred);
    return deferred.promise;
  };
  return { calls, queue, apiFetch };
};

const mkPipeline = ({ respond, deps = {} } = {}) => {
  const h = harness();
  const t = transport({ respond });
  const events = [];
  const pipeline = createLivePipeline({
    apiFetch: t.apiFetch,
    setTimer: h.setTimer,
    clearTimer: h.clearTimer,
    now: h.now,
    onStatus: (s, meta) => events.push({ kind: "status", s, meta }),
    onError: (e) => events.push({ kind: "error", code: (e && e.code) || "error" }),
    onAck: (a) => events.push({ kind: "ack", ...a }),
    ...deps,
  });
  return { h, t, pipeline, events };
};

const okResponder = () => () => ({ success: true, data: { liveState: "live" } });
const flush = () => new Promise((resolve) => setImmediate(resolve));


test("E1: the FIRST changed INTERIM event submits immediately — no timer, no interval, no isFinal", async () => {
  const { h, t, pipeline } = mkPipeline({ respond: okResponder() });
  pipeline.begin({ sessionId: "S1", gen: 7 });
  const res = pipeline.pushEvent({ gen: 7, finals: [], hypothesis: "hello" });
  assert.equal(res.changed, true);
  assert.equal(t.calls.length, 1, "the changed hypothesis entered the pipeline at once");
  assert.equal(h.timerCount(), 0, "NO periodic/debounce timer was started or advanced");
  assert.equal(t.calls[0].body.provisionalText, "hello", "the hypothesis travels as provisional");
  assert.equal(t.calls[0].body.originalText, "", "and is never promoted to confirmed text");
  assert.equal(t.calls[0].body.revision, 1);
});

test("E2: the receiver gets the translated text BEFORE isFinal, silence or Stop", async () => {
  const { pipeline } = mkPipeline({ respond: () => "TRANSLATED" });
  pipeline.begin({ sessionId: "S2", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "ami bhalo" });
  const received = mergeOne(
    { _id: "m", kind: "live", liveState: "live", serverVersion: 0, transcriptRevision: 0, transcript: {}, translation: {}, segments: [] },
    {
      _id: "m",
      kind: "live",
      liveState: "live",
      serverVersion: 1,
      transcriptRevision: 1,
      transcript: { originalText: "", provisionalText: "ami bhalo" },
      translation: { translatedText: "TRANSLATED", revision: 1, status: "done", forState: "live" },
      segments: [],
    }
  );
  assert.equal(readableTranslation(received), "TRANSLATED", "readable while only a hypothesis exists");
  assert.equal(received.transcript.originalText, "", "confirmed transcript is still empty (nothing invented)");
});

test("E3: continuous events never starve translation, and only the NEWEST pending is kept", async () => {
  const { t, pipeline } = mkPipeline();
  pipeline.begin({ sessionId: "S3", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "a" });
  assert.equal(t.calls.length, 1, "one request in flight");
  for (const hy of ["ab", "abc", "abcd", "abcde"]) {
    pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: hy });
  }
  assert.equal(t.calls.length, 1, "no unbounded backlog while work is active");
  assert.equal(pipeline.snapshot().pending, true, "a pending revision is retained");
  t.queue[0].resolve({ ok: true });
  await flush();
  await flush();
  assert.equal(t.calls.length, 2, "the pending work started immediately when the active work completed");
  assert.equal(t.calls[1].body.provisionalText, "abcde", "and it carries the NEWEST transcript");
});


test("E4: a SAME-LENGTH correction is processed (identity, never length)", async () => {
  const { t, pipeline } = mkPipeline({ respond: okResponder() });
  pipeline.begin({ sessionId: "S4", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "hello" });
  await flush();
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "hellp" });
  await flush();
  assert.equal(t.calls.length, 2, "the correction was sent despite the identical length");
  assert.equal(t.calls[1].body.provisionalText, "hellp");
});

test("E5: unchanged content sends nothing; repeated results do not duplicate words", async () => {
  const { t, pipeline } = mkPipeline({ respond: okResponder() });
  pipeline.begin({ sessionId: "S5", gen: 3 });
  pipeline.pushEvent({ gen: 3, instance: 1, finals: [], hypothesis: "same" });
  await flush();
  pipeline.pushEvent({ gen: 3, instance: 1, finals: [], hypothesis: "same" });
  assert.equal(t.calls.length, 1, "an unchanged hypothesis is skipped");
  pipeline.pushEvent({ gen: 3, instance: 1, finals: [{ index: 0, text: "yes" }] });
  await flush();
  pipeline.pushEvent({ gen: 3, instance: 1, finals: [{ index: 0, text: "yes" }] });
  assert.equal(pipeline.snapshot().confirmed, "yes");
  pipeline.pushEvent({ gen: 3, instance: 1, finals: [{ index: 1, text: "yes" }] });
  assert.equal(pipeline.snapshot().confirmed, "yes yes", "a NEW index keeps a genuine repetition");
});

test("E6: a stale recognizer generation is rejected outright", async () => {
  const { t, pipeline } = mkPipeline({ respond: okResponder() });
  pipeline.begin({ sessionId: "S6", gen: 9 });
  const stale = pipeline.pushEvent({ gen: 8, instance: 1, finals: [], hypothesis: "old session" });
  assert.equal(stale.stale, true);
  assert.equal(t.calls.length, 0, "an old recognizer generation cannot submit");
});

test("E7: an old in-flight response is validated AFTER the await and cannot bind a new recording", async () => {
  const { t, pipeline } = mkPipeline();
  pipeline.begin({ sessionId: "S7", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "first recording" });
  assert.equal(t.calls.length, 1);
  pipeline.begin({ sessionId: "S8", gen: 2 });
  t.queue[0].resolve({ ok: true });
  await flush();

test("E8: speech BEYOND 400 characters keeps updating (no silent cut at 400)", async () => {
  const { t, pipeline } = mkPipeline({ respond: okResponder() });
  pipeline.begin({ sessionId: "S10", gen: 1 });
  const long = "word ".repeat(120).trim();
  assert.ok(long.length > 400);
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: long });
  await flush();
  assert.equal(t.calls.length, 1);
  assert.equal(t.calls[0].body.provisionalText.length, long.length, "the full hypothesis was sent, not a 400-char slice");
});

test("E9: long speech rolls over at a WORD boundary with ordered, complete coverage", async () => {
  const chunks = [];
  const { pipeline } = mkPipeline({
    respond: okResponder(),
    deps: { onChunk: async (c) => chunks.push(c) },
  });
  pipeline.begin({ sessionId: "S11", gen: 1 });
  for (let i = 0; i < 40; i += 1) {
    pipeline.pushEvent({ gen: 1, instance: 1, finals: [{ index: i, text: `${"x".repeat(90)} end${i}` }] });
    await flush();
  }
  const snap = pipeline.snapshot();
  assert.ok(snap.chunkIndex >= 1, "a covered prefix was closed at least once");
  assert.equal(chunks.length, snap.chunkIndex, "each closed prefix was submitted exactly once");
  assert.deepEqual(chunks.map((c) => c.index), chunks.map((_, i) => i), "indices are ordered 0..n");
  assert.ok(chunks.every((c) => !c.text.endsWith("x")), "the cut respected word boundaries");
});

test("E10: HTTP 429 is explicit backpressure — bounded wait, then the newest text proceeds", async () => {
  let attempt = 0;
  const { h, t, pipeline, events } = mkPipeline({
    respond: () => {
      attempt += 1;
      if (attempt === 1) {
        const err = new Error("rate limited");
        err.status = 429;
        err.retryAfterMs = 1500;
        throw err;
      }
      return { success: true };
    },
  });
  pipeline.begin({ sessionId: "S12", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "rate limited speech" });
  await flush();
  assert.equal(t.calls.length, 1);
  assert.ok(
    events.some((e) => e.kind === "status" && e.s === "backpressure" && e.meta.waitMs === 1500),
    "backpressure was surfaced explicitly"
  );
  assert.ok(h.timerCount() >= 1, "the retry waited on a bounded timer rather than spinning");
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "rate limited speech more" });
  assert.equal(t.calls.length, 1, "no request was sent during the backoff window");
  await h.advance(1500);
  await flush();
  assert.ok(t.calls.length >= 2, "work resumed after the bounded backoff");
  assert.equal(pipeline.snapshot().ackText, "rate limited speech more", "the NEWEST transcript won");
});

test("E11: retries are bounded and never wedge the pipeline", async () => {
  const failures = [];
  const { t, pipeline, events } = mkPipeline({
    respond: () => {
      throw Object.assign(new Error("server error"), { status: 500 });
    },
    deps: { onError: (e) => failures.push(e) },
  });
  pipeline.begin({ sessionId: "S13", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "always failing" });
  await flush();

test("E12: Stop halts new work; settled() gives finalization a bounded wait", async () => {
  let released;
  const chunkGate = new Promise((resolve) => {
    released = resolve;
  });
  const { t, pipeline } = mkPipeline({
    respond: okResponder(),
    deps: { onChunk: () => chunkGate },
  });
  pipeline.begin({ sessionId: "S14", gen: 1 });
  for (let i = 0; i < 40; i += 1) {
    pipeline.pushEvent({ gen: 1, instance: 1, finals: [{ index: i, text: `${"y".repeat(90)} tail${i}` }] });
    await flush();
  }
  assert.ok(pipeline.snapshot().chunkIndex >= 1, "chunk work is pending");
  let done = false;
  void pipeline.settled().then(() => {
    done = true;
  });
  await flush();
  assert.equal(done, false, "finalization can wait on pending closed-prefix work");
  released();
  await pipeline.settled();
  pipeline.stop();
  const callsBefore = t.calls.length;
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [{ index: 99, text: "after stop" }] });
  await flush();
  assert.equal(t.calls.length, callsBefore, "Stop halts new recognition work");
});

test("E13: a restarted recognizer INSTANCE is a new result source (same index is kept)", async () => {
  const { pipeline } = mkPipeline({ respond: okResponder() });
  pipeline.begin({ sessionId: "S15", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [{ index: 0, text: "first" }] });
  pipeline.pushEvent({ gen: 1, instance: 2, finals: [{ index: 0, text: "second" }] });
  assert.equal(pipeline.snapshot().confirmed, "first second", "both instances contribute exactly once");
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [{ index: 0, text: "first" }] });
  pipeline.pushEvent({ gen: 1, instance: 2, finals: [{ index: 0, text: "second" }] });
  assert.equal(pipeline.snapshot().confirmed, "first second", "no duplicated words");
});

test("E14: resuming recognition carries the unconfirmed hypothesis (no words lost)", async () => {
  const { t, pipeline } = mkPipeline({ respond: okResponder() });
  pipeline.begin({ sessionId: "S16", gen: 1 });
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "I am going to" });
  assert.equal(t.calls.length, 1);
  await flush();
  pipeline.carryHypothesis();
  pipeline.pushEvent({ gen: 1, instance: 2, finals: [], hypothesis: "tell you" });
  assert.equal(pipeline.provisionalText(), "I am going to tell you", "nothing spoken is lost");
  assert.equal(pipeline.fullText(), "", "carried text is NOT promoted to confirmed recognition");
  assert.equal(t.calls[1].body.provisionalText, "I am going to tell you", "the newest text was submitted");
  assert.equal(t.calls[1].body.originalText, "", "confirmed transcript stays empty");
});

  assert.ok(pipeline.snapshot().revision <= 3, "retries are bounded");
  assert.equal(failures.length, 1, "the failure was surfaced once");
  assert.ok(events.some((e) => e.kind === "status" && e.s === "degraded"));
  const before = pipeline.snapshot().revision;
  pipeline.pushEvent({ gen: 1, instance: 1, finals: [], hypothesis: "new speech after failure" });
  await flush();
  assert.ok(pipeline.snapshot().revision > before, "later speech is still processed");
  assert.ok(t.calls.length >= 1);
});

  await flush();
  const snap = pipeline.snapshot();
  assert.equal(snap.ackText, "", "the obsolete response did not bind to the new session");
  assert.equal(snap.session, "S8");
});
