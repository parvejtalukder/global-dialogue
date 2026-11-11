// ACTUAL MOUNT/EXECUTION test for the real hook source.
//
// This is what would have caught "ReferenceError: detectSpeechRecognition is not defined":
// the hook is executed with a React hook runtime, a fake SpeechRecognition engine and a
// stubbed API, and its effects plus start()/stop() callbacks are driven for real.
//
// Run with the alias loader:
//   node --import ./audit/voice/helpers/register.mjs --test audit/voice/useLiveVoice.mount.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { createHookRuntime, installBrowserStubs } from "./helpers/hookRuntime.mjs";

const flush = () => new Promise((resolve) => setImmediate(resolve));
// A few macrotask turns: enough for the hook's awaits, the finalize response and one poll
// tick to settle WITHOUT leaving a timer pending behind us.
const settle = async (turns = 6) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
};

// Bounded wait for an asynchronous condition (never an unbounded hang).
const waitFor = async (predicate, { timeoutMs = 3000, stepMs = 10 } = {}) => {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) return false;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return true;
};

// TIMER PROBE. Pending timers/intervals keep the Node event loop alive, which is what makes
// "the test hangs" - so we track them instead of guessing. Any handle still live when a
// recording has reached a TERMINAL state is a genuine cleanup leak.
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
    const key = `timeout#${(seq += 1)}(${ms}ms)`;
    const handle = original.setTimeout(
      (...args) => {
        live.delete(handle);
        return fn(...args);
      },
      ms,
      ...rest
    );
    live.set(handle, key);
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

// ---- fake browser engine + API ---------------------------------------------------
const createEngine = () => {
  const engines = [];
  class FakeSpeechRecognition {
    constructor() {
      this.instanceId = engines.length + 1;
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
  return { FakeSpeechRecognition, engines, latest: () => engines[engines.length - 1] };
};

const mountHook = async ({ userLanguage = "bn" } = {}) => {
  installBrowserStubs();
  const probe = installTimerProbe();
  const { FakeSpeechRecognition, engines, latest } = createEngine();
  globalThis.window.SpeechRecognition = FakeSpeechRecognition;
  globalThis.window.webkitSpeechRecognition = FakeSpeechRecognition;

  const calls = [];
  // Minimal stand-in for the live session service: 'live' while recording, 'finalizing'
  // after the finalize call, and authoritatively 'final' afterwards - exactly the
  // transition the hook's bounded recovery poll is allowed to trust.
  let serverState = "live";
  globalThis.__apiFetchStub = async (path, init = {}) => {
    const method = init.method || "GET";
    calls.push({ path, method, body: init.body ? JSON.parse(init.body) : null });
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
  // Re-render on demand so state updated by events/effects becomes observable.
  const rerender = () => runtime.render(hookModule.default, props).api;
  const finish = () => {
    // Evidence, not guesswork: whatever is still live here is what would keep Node's event
    // loop (and therefore the test run) alive.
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
    // Lets a test decide WHEN the authoritative answer arrives (the recovery poll must be
    // bounded, not optimistic).
    setServerState: (value) => {
      serverState = value;
    },
  };
};

// A SpeechRecognition result is an array of ALTERNATIVES: results[i][0].transcript
const results = (transcript) => { const result = [{ transcript }]; result.isFinal = false; return Object.assign([result], { length: 1 }); };

test("M1: mounting the real hook executes without a ReferenceError, and start() runs the browser recognizer", async () => {
  const { mounted, calls, latest, probe, finish, setServerState } = await mountHook();
  assert.equal(typeof mounted.api.start, "function", "the hook exposes start()");
  assert.equal(mounted.api.supported, true, "the mount effect detected the browser engine (no ReferenceError)");
  assert.equal(mounted.api.localeReady, true, "the profile language maps to a recognizer locale");

  await mounted.api.start();
  await flush();
  const engine = latest();
  assert.ok(engine, "a SpeechRecognition instance was created");
  assert.equal(engine.started, 1, "recognition.start() was called");
  assert.equal(engine.lang, "bn-BD", "the recognizer uses the sender's profile language");
  assert.equal(engine.continuous, true, "continuous recognition requested");
  assert.equal(engine.interimResults, true, "interim results enabled");
  assert.ok(
    calls.some((c) => c.path === "/messages/live" && c.method === "POST"),
    "only the existing session route starts the bubble"
  );
  assert.ok(!calls.some((c) => String(c.path).includes("voice/token")), "no credential endpoint is ever called");
  mounted.api.stop();
  await settle();
  setServerState("final");
  await waitFor(() => probe.pending().length === 0);
  assert.deepEqual(probe.pending(), [], "a stopped recording leaves no live timer behind");
  finish();
});

test("M2: interim-only speech is submitted for translation BEFORE any final marker or Stop", async () => {
  const { mounted, calls, latest, probe, finish, setServerState } = await mountHook();
  await mounted.api.start();
  await flush();
  latest().onresult({ resultIndex: 0, results: results("ami bhalo") });
  await flush();
  const patches = calls.filter((c) => c.method === "PATCH" && c.path.includes("/messages/live/"));
  assert.equal(patches.length, 1, "the interim hypothesis was submitted immediately");
  assert.equal(patches[0].body.provisionalText, "ami bhalo");
  assert.equal(patches[0].body.originalText, "", "an interim is never sent as confirmed text");
  mounted.api.stop();
  await settle();
  setServerState("final");
  await waitFor(() => probe.pending().length === 0);
  finish();
});

test("M3: the live area updates while speaking, and Stop drains + finalizes the SAME session", async () => {
  const { mounted, rerender, calls, latest, probe, finish, setServerState } = await mountHook();
  await mounted.api.start();
  await flush();
  const engine = latest();
  engine.onresult({ resultIndex: 0, results: results("ek") });
  await flush();
  engine.onresult({ resultIndex: 0, results: results("ek dui") });
  await flush();
  assert.equal(latest().onresult !== null, true, "the recognizer is wired");
  const observed = rerender();
  assert.equal(observed.interim, "ek dui", "the composer's live area shows the changing transcript");
  const sessionId = observed.sessionId;
  assert.ok(sessionId, "the recording owns a session id");

  mounted.api.stop();
  await flush();
  assert.equal(engine.stopped, 1, "Stop stopped recognition (draining remaining results)");
  await settle();
  const finalizeCall = calls.find((c) => c.path.endsWith("/finalize"));
  assert.ok(finalizeCall, "Stop reconciled the same session");
  assert.equal(
    String(finalizeCall.path).includes(String(sessionId)),
    true,
    "finalization targets the SAME session the bubble was created for (one bubble)"
  );

  // The authoritative answer releases the bounded recovery poll and every other timer.
  setServerState("final");
  await waitFor(() => probe.pending().length === 0);
  assert.equal(rerender().state, "final", "the authoritative terminal state was applied");
  assert.deepEqual(probe.pending(), [], "no timer outlives a terminal recording");

  calls.length = 0;
  await mounted.api.start();
  await flush();
  assert.equal(latest().instanceId, 2, "a fresh recognizer is used for the new recording");
  mounted.api.stop();
  await settle();
  setServerState("final");
  await waitFor(() => probe.pending().length === 0);
  finish();
});

test("M4: a permission failure is terminal and never restarts recognition", async () => {
  const { mounted, rerender, latest, engines, probe, finish, setServerState } = await mountHook();
  await mounted.api.start();
  await flush();
  const engine = latest();
  engine.onerror({ error: "not-allowed" });
  await flush();
  const afterError = rerender();
  assert.match(String(afterError.error), /permission/i, "an actionable permission message is surfaced");
  assert.equal(afterError.state, "failed", "the session is terminal");
  engine.onend();
  await flush();
  assert.equal(engines.length, 1, "the microphone is never silently restarted");
  mounted.api.stop();
  await settle();
  setServerState("final");
  assert.equal(await waitFor(() => probe.pending().length === 0), true,
    `a failed session releases every timer (still armed: ${probe.pending().join(", ")})`);
  finish();
});

test("M5: an unsupported profile language keeps the microphone disabled (no silent fallback)", async () => {
  const { mounted, rerender, calls, engines, probe, finish } = await mountHook({ userLanguage: "!!!" });
  assert.equal(mounted.api.localeReady, false, "the profile language is reported as unusable");
  assert.equal(mounted.api.supported, true, "the browser engine itself is still available");

  await mounted.api.start();
  await flush();
  assert.equal(engines.length, 0, "no recognizer is started without a supported language");
  const afterStart = rerender();
  assert.equal(afterStart.state, "idle", "the session stays idle");
  assert.match(String(afterStart.error), /language/i, "the cause is explained to the user");
  assert.equal(
    calls.some((c) => c.path === "/messages/live"),
    false,
    "no live session (and no translation) is created"
  );
  assert.deepEqual(probe.pending(), [], "nothing is left armed");
  finish();
});

test("M6: an unexpected engine end preserves the provisional speech and restarts within the bound", async () => {
  const { mounted, rerender, latest, engines, probe, finish } = await mountHook();
  await mounted.api.start();
  await flush();
  const first = latest();
  first.onresult({ resultIndex: 0, results: results("ami bhalo") });
  await flush();

  // The engine ends WITHOUT Stop (a real browser does this after a pause).
  first.onend();
  await settle(60);
  assert.equal(engines.length, 2, "recognition was restarted (bounded restart)");
  assert.equal(latest().lang, first.lang, "the restart keeps the profile language");
  assert.equal(latest().started, 1, "the fresh engine was started");
  const restored = rerender();
  assert.equal(restored.interim, "ami bhalo", "the provisional speech is NOT lost across a restart");
  assert.notEqual(restored.state, "failed", "a transient engine end is not a failure");

  mounted.api.stop();
  await settle();
  assert.ok(latest().stopped >= 1, "Stop still stops the session");
  finish();
});

test("M7: an unanswered finalize keeps exactly the bounded recovery poll armed, and a terminal answer releases it", async () => {
  const { mounted, probe, finish, setServerState } = await mountHook();
  await mounted.api.start();
  await flush();
  mounted.api.stop();
  await settle();

  const armed = probe.pending();
  assert.ok(
    armed.some((key) => key.startsWith("interval")),
    `the bounded recovery poll is what stays armed while the server has not answered (${armed.join(", ")})`
  );
  assert.equal(probe.pending().length <= 2, true, "nothing else is left armed");

  // The authoritative answer arrives -> the poll releases its interval.
  setServerState("final");
  await waitFor(() => probe.pending().length === 0);
  assert.deepEqual(probe.pending(), [], "a terminal answer releases every timer");
  finish();
});
