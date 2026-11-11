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

const mountRoom = async ({
  engine = "ok",
  language = "en",
  admin = false,
  serverTurn = null,
  floorTurnId = "t1",
} = {}) => {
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
    const method = init.method || "GET";
    calls.push({ path: target, method, body: init.body ? JSON.parse(init.body) : null });
    // Create-turn response is server-controlled: it is the AUTHORITATIVE turn id, and a
    // test must be able to hand back a DIFFERENT id than the client's `floor` copy.
    if (target === "/groups/g1/turns" && method === "POST") {
      return serverTurn ?? { success: true, data: { turns: [] } };
    }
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
        floor: { state: "granted", speakerId: "u1", turnId: floorTurnId },
      },
    };
  };

  // The recording heartbeat is an interval; capture it so its URL can be asserted without
  // waiting 7 real seconds (the hook uses setInterval exactly once, for the heartbeat).
  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn) => {
    intervals.push(fn);
    return intervals.length;
  };
  const restoreTimers = () => {
    globalThis.setInterval = realSetInterval;
  };
  const tick = async () => {
    for (const fn of [...intervals]) fn();
    await settle();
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
  const dispose = () => {
    mounted.cleanups.forEach((fn) => fn());
    restoreTimers();
  };

  return { api: () => mounted.api, rerender, calls, of, posts, dispose, engines, handlers, tick, restoreTimers };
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

// --- the turn-id contract: what POST /turns RETURNS is what every later call must address ---

test("G-SP5: PATCH, heartbeat and finalize use the turnId the SERVER returned, never the client's floor copy", async (t) => {
  const h = await mountRoom({
    // The authoritative turn is 42. The client's `floor` copy still says "t1": a re-granted or
    // re-created turn can leave both ids looking plausible, which is how a stale id slips in.
    serverTurn: {
      success: true,
      data: { turn: { turnId: 42 }, speakerLanguage: "en", floor: { state: "recording", speakerId: "u1", turnId: 42 } },
    },
    floorTurnId: "t1",
  });
  t.after(() => h.restoreTimers());
  await h.api().open(ROOM);
  await settle();
  await h.rerender().startSpeaking();
  await settle();
  // Flushing state registers the recording heartbeat interval (captured by the harness).
  assert.equal(h.rerender().speaking, true, "recording started");

  // A finished phrase produces a cumulative transcript snapshot (PATCH /turns/[turnId]).
  h.engines[0].onresult({
    resultIndex: 0,
    results: [Object.assign([{ transcript: "hello" }], { isFinal: true })],
  });
  await settle();
  await h.tick(); // the heartbeat, driven deterministically instead of waiting 7s
  await h.rerender().stopSpeaking();
  await settle();

  const paths = h.calls.map((c) => c.path);
  assert.ok(paths.includes("/groups/g1/turns/42"), "the snapshot targets the server's turn id");
  assert.ok(paths.includes("/groups/g1/turns/42/heartbeat"), "the heartbeat targets the server's turn id");
  assert.ok(paths.includes("/groups/g1/turns/42/finalize"), "the finalize targets the server's turn id");
  assert.equal(
    paths.some((p) => p.includes("/turns/t1")),
    false,
    "the stale client-side id is never used in any URL"
  );
  h.dispose();
});

test("G-SP6: a failed mic start releases the SERVER's turn, not the client's floor copy", async (t) => {
  const h = await mountRoom({
    engine: "throw",
    serverTurn: { success: true, data: { turn: { turnId: 42 } } },
    floorTurnId: "t1",
  });
  t.after(() => h.restoreTimers());
  await h.api().open(ROOM);
  await settle();
  await h.rerender().startSpeaking();
  await settle();

  const interrupts = h.posts("/interrupt");
  assert.equal(interrupts.length, 1, "the unusable turn is released (the floor is not held hostage)");
  assert.equal(
    interrupts[0].path,
    "/groups/g1/turns/42/interrupt",
    "the release addresses the turn the server actually created"
  );
  assert.equal(
    h.calls.some((c) => c.path.includes("/turns/t1")),
    false,
    "the stale client-side id is never used"
  );
  h.dispose();
});

test("G-SP7: an unidentified turn never starts the mic and never addresses /turns/null", async (t) => {
  // A response with no turn id AND no floor id: there is nothing authoritative to address, so
  // the only safe behaviour is to refuse to record (a mic writing to /turns/null is invisible).
  const h = await mountRoom({ serverTurn: { success: true, data: {} }, floorTurnId: null });
  t.after(() => h.restoreTimers());
  await h.api().open(ROOM);
  await settle();
  await h.rerender().startSpeaking();
  await settle();

  const api = h.rerender();
  assert.equal(api.speaking, false, "the mic was never started");
  assert.equal(h.engines.length, 0, "no recognizer was created");
  assert.equal(
    h.calls.some((c) => c.path.includes("/turns/null")),
    false,
    "no request addresses an unknown turn"
  );
  assert.match(String(api.error), /turn id/i, "the failure is surfaced to the member instead of failing silently");
  h.dispose();
});
