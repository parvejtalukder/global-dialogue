// ACTUAL MOUNT/EXECUTION test for the room ACTION lifecycle in the real useGroups hook.
//
// Executing the hook is the only way to prove these three failures are gone:
//   (a) a failed microphone start must NOT leave the control dead — the old code returned
//       silently forever because `recRef.current` was never released in the catch;
//   (b) a failed start must NOT leave the room believing it has a speaker (the created
//       turn is released instead of holding the floor);
//   (c) a removed member must not be left in a room that can only answer 403.
//
// Run with the alias loader:
//   node --import ./audit/voice/helpers/register.mjs --test audit/groups/groups.speaking.mount.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { createHookRuntime, installBrowserStubs } from "../voice/helpers/hookRuntime.mjs";

const settle = async (turns = 10) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const ROOM = { _id: "g1", name: "Room", imageUrl: "" };

// Fake SpeechRecognition engines: `start()` either throws (mic refused / already started)
// or works — exactly the difference between a recoverable and a dead control.
const createEngine = (mode = "ok") => {
  const engines = [];
  class FakeSpeechRecognition {
    constructor() {
      this.instanceId = engines.length + 1;
      engines.push(this);
    }
    start() {
      if (mode === "throw") throw new Error("microphone start failed");
    }
    stop() {}
  }
  return { FakeSpeechRecognition, engines };
};

const mountRoom = async ({ engine = "ok", language = "en", admin = false } = {}) => {
  installBrowserStubs();
  const { FakeSpeechRecognition, engines } = createEngine(engine);
  globalThis.window.SpeechRecognition = FakeSpeechRecognition;
  globalThis.window.webkitSpeechRecognition = FakeSpeechRecognition;

  const calls = [];
  const handlers = new Map();
  const socket = {
    on: (type, fn) => handlers.set(type, fn),
    off: (type) => handlers.delete(type),
    emit: () => {},
  };
  globalThis.__apiFetchStub = async (path, init = {}) => {
    const target = String(path);
    calls.push({ path: target, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
    if (target.endsWith("/history-language")) return { success: true, data: { language: "en", generated: 0 } };
    if (target.endsWith("/turns")) return { success: true, data: { turns: [] } };
    if (target === "/groups") return { success: true, data: { groups: [] } };
    // The stub room is granted to ME, so `iHoldFloor` is true and "Start speaking" is live.
    return {
      success: true,
      data: {
        group: { ...ROOM, membership: "member", memberCount: 1 },
        members: [{ userId: "u1", displayName: "Me", role: "groupAdmin", language }],
        hands: [],
        floor: { state: "granted", speakerId: "u1", turnId: "t1" },
      },
    };
  };

  const hook = (await import("../../src/hooks/useGroups.js")).default;
  const runtime = createHookRuntime();
  let props = { socket, dbUser: { _id: "u1", language }, isSystemAdmin: admin };
  let mounted = runtime.mount(hook, props);
  const rerender = (next = props) => {
    props = next;
    mounted = runtime.render(hook, props);
    return mounted.api;
  };
  const of = (suffix) => calls.filter((c) => c.path.endsWith(suffix));
  // Mutating calls only: a GET and a POST can share a path (…/turns), and counting both
  // would hide what the action actually did.
  const posts = (suffix) => calls.filter((c) => c.method === "POST" && c.path.endsWith(suffix));
  // Releases the hook's effects (e.g. the recording heartbeat interval) so the test
  // process can exit — a live recording would otherwise keep Node alive.
  const dispose = () => mounted.cleanups.forEach((fn) => fn());

  return { api: () => mounted.api, rerender, calls, of, posts, dispose, engines, handlers };
};

test("G-SP1: a failed mic start recovers — the control is never left dead, and the turn is released", async () => {
  const h = await mountRoom({ engine: "throw" });
  await h.api().open(ROOM);
  await settle();
  const api = h.rerender();
  assert.equal(api.floor?.speakerId, "u1", "the member holds the floor, so Start speaking is live");

  await api.startSpeaking();
  await settle();
  const afterFailure = h.rerender();
  assert.match(String(afterFailure.error), /microphone start failed/i, "the failure is surfaced, not swallowed");
  assert.equal(afterFailure.speaking, false, "the room is not left 'speaking'");
  assert.notEqual(afterFailure.speakerStatus, "recording", "and the status is not left recording");

  assert.equal(h.posts("/turns").length, 1, "the turn was created once");
  assert.equal(h.posts("/interrupt").length, 1, "the unusable turn is released (the floor is not held hostage)");

  // THE REGRESSION: clicking again must TRY AGAIN. Before the fix the guard saw a stale
  // `recRef.current` and returned silently — forever.
  await afterFailure.startSpeaking();
  await settle();
  assert.equal(h.posts("/turns").length, 2, "a second click starts a new attempt instead of silently doing nothing");
  h.dispose();
});

test("G-SP2: a healthy start still runs once (the double-start guard is intact)", async () => {
  const h = await mountRoom({ engine: "ok" });
  await h.api().open(ROOM);
  await settle();
  const api = h.rerender();

  await api.startSpeaking();
  await settle();
  const started = h.rerender();
  assert.equal(started.speaking, true, "recording started");
  assert.equal(h.engines.length, 1, "exactly one recognizer was created");

  await started.startSpeaking();
  await settle();
  assert.equal(h.posts("/turns").length, 1, "a second start while recording does not create another turn");
  assert.equal(h.engines.length, 1, "and never starts a second recognizer");
  h.dispose();
});

test("G-SP3: a removed member leaves the room instead of looping on 403", async () => {
  const h = await mountRoom();
  await h.api().open(ROOM);
  await settle();
  assert.equal(h.rerender().selected?._id, "g1", "the room is open");

  // The server broadcasts a membership change; this one is MY removal.
  const onMembership = h.handlers.get("groupMembership");
  assert.equal(typeof onMembership, "function", "the hook subscribed to membership changes");
  onMembership({ groupId: "g1", userId: "u1", membership: null });
  await settle();
  const closed = h.rerender();

  assert.equal(closed.selected, null, "the removed member's room is closed, not left broken");
});

test("G-SP4: someone ELSE's removal never closes my room", async () => {
  const h = await mountRoom();
  await h.api().open(ROOM);
  await settle();
  h.rerender();
  const onMembership = h.handlers.get("groupMembership");
  onMembership({ groupId: "g1", userId: "other-user", membership: null });
  await settle();
  assert.equal(h.rerender().selected?._id, "g1", "the observer keeps the room open");
});
