// ACTUAL MOUNT/EXECUTION test for the reader-language LOCK in the REAL useGroups hook.
//
// The room has no language selector any more, so two behaviours can ONLY be proven by
// executing the hook source:
//   (a) opening a room AUTO-PREPARES the profile language — including the explicit
//       `previous: ""` that keeps the no-op guard from swallowing the very first
//       backfill (the reference has just been seeded with the same value);
//   (b) a later profile-language change re-locks an OPEN room (once), and never
//       touches a CLOSED one.
//
// Run with the alias loader:
//   node --import ./audit/voice/helpers/register.mjs --test audit/groups/groups.reader-language.mount.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import { createHookRuntime, installBrowserStubs } from "../voice/helpers/hookRuntime.mjs";

// Several macrotask turns: enough for the hook's awaited fetches, the fire-and-forget
// history preparation and the merge re-fetch to settle.
const settle = async (turns = 10) => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const ROOM = { _id: "g1", name: "Room", imageUrl: "" };
const FINAL_TURN = { turnId: 1, state: "final", speakerLanguage: "en", transcript: { originalText: "hello" } };
const LIVE_TURN = { turnId: 1, state: "recording", speakerLanguage: "en", transcript: { originalText: "hi" } };

const mountRoom = async ({ language = "bn", serverTurns = [FINAL_TURN] } = {}) => {
  installBrowserStubs();
  const calls = [];
  // The alias loader routes @/utils/apiFetch to this stub, so every request the hook
  // makes is recorded — no network, no Firebase.
  globalThis.__apiFetchStub = async (path, init = {}) => {
    const target = String(path);
    calls.push({
      path: target,
      method: init.method || "GET",
      body: init.body ? JSON.parse(init.body) : null,
    });
    if (target.endsWith("/history-language")) {
      return { success: true, data: { language: "bn", generated: 2 } };
    }
    if (target.endsWith("/turns")) return { success: true, data: { turns: serverTurns } };
    if (target === "/groups") return { success: true, data: { groups: [] } };
    return {
      success: true,
      data: {
        group: { ...ROOM, membership: "member", memberCount: 1 },
        members: [],
        hands: [],
        floor: { state: "idle", speakerId: null, turnId: null },
      },
    };
  };

  const hook = (await import("../../src/hooks/useGroups.js")).default;
  const runtime = createHookRuntime();
  let props = { socket: null, dbUser: { _id: "u1", language }, isSystemAdmin: false };
  let mounted = runtime.mount(hook, props);

  // Re-execute the hook with the current props (what React does after an event/effect),
  // so values updated since the last render become observable.
  const rerender = (next = props) => {
    props = next;
    mounted = runtime.render(hook, props);
    return mounted.api;
  };
  const historyCalls = () => calls.filter((c) => c.path.endsWith("/history-language"));

  return {
    api: () => mounted.api,
    rerender,
    calls,
    historyCalls,
    // Change the DB profile language the way a reload after the profile popup would.
    setLanguage: (next) => rerender({ ...props, dbUser: { ...props.dbUser, language: next } }),
  };
};

test("G-RL1: the room reads in the profile language and no manual override exists", async () => {
  const h = await mountRoom({ language: "bn" });
  assert.equal(h.api().readerLanguage, "bn", "the room's reading language IS the profile language");
  assert.equal(h.historyCalls().length, 0, "nothing is prepared before a room is open");
  assert.equal(
    typeof h.api().changeReaderLanguage,
    "undefined",
    "the switcher is gone: the hook exposes no way to change the reading language"
  );
});

test("G-RL2: opening a room auto-prepares the profile language (the first backfill is not swallowed)", async () => {
  const h = await mountRoom({ language: "bn" });
  await h.api().open(ROOM);
  await settle();
  const api = h.rerender();

  assert.equal(api.selected?._id, "g1", "the room is open");
  assert.equal(api.readerLanguage, "bn", "the open room reads in the profile language");
  const hist = h.historyCalls();
  assert.equal(hist.length, 1, "opening prepared the language exactly once");
  assert.equal(hist[0].path, "/groups/g1/history-language");
  assert.equal(hist[0].method, "POST");
  assert.deepEqual(hist[0].body, { language: "bn", limit: 20 });
  assert.equal(api.languageBusy, false, "preparation settled");
  assert.equal(api.languageNotice, "Prepared 2 older turns in BN.", "the outcome is still surfaced to the reader");
});

test("G-RL3: a profile-language change re-locks the OPEN room once and never duplicates work", async () => {
  const h = await mountRoom({ language: "bn" });
  await h.api().open(ROOM);
  await settle();
  h.rerender();

  h.setLanguage("hi");
  await settle();
  const api = h.rerender();
  assert.equal(api.readerLanguage, "hi", "the open room re-locks to the new profile language");
  const hist = h.historyCalls();
  assert.equal(hist.length, 2, "the new language is prepared once");
  assert.deepEqual(hist[1].body, { language: "hi", limit: 20 });

  // A re-render WITHOUT a language change must not queue another backfill.
  h.rerender();
  await settle();
  assert.equal(h.historyCalls().length, 2, "a resync to the language already in use is a no-op");
});

test("G-RL4: a CLOSED room is never prepared, and reopening prepares the current language", async () => {
  const h = await mountRoom({ language: "bn" });
  await h.api().open(ROOM);
  await settle();
  h.rerender();

  h.api().close();
  h.rerender();
  h.setLanguage("ta");
  await settle();
  const api = h.rerender();
  assert.equal(api.selected, null, "the room is closed");
  assert.equal(api.readerLanguage, "ta", "the profile language still tracks the member");
  assert.equal(h.historyCalls().length, 1, "a closed room is never prepared in the background");

  await h.api().open(ROOM);
  await settle();
  h.rerender();
  const hist = h.historyCalls();
  assert.equal(hist.length, 2, "reopening prepares the language the member now uses");
  assert.deepEqual(hist[1].body, { language: "ta", limit: 20 });
});

test("G-RL5: a fresh / not-yet-finalized room spends NO history request (429 guard)", async () => {
  // An empty room: there is nothing to backfill, so the strict `history` rate limit
  // (5/min) must not be touched just by opening it.
  const empty = await mountRoom({ language: "bn", serverTurns: [] });
  await empty.api().open(ROOM);
  await settle();
  const emptyApi = empty.rerender();
  assert.equal(emptyApi.selected?._id, "g1", "the room is still open and readable");
  assert.equal(emptyApi.readerLanguage, "bn", "and it still reads in the profile language");
  assert.equal(emptyApi.languageBusy, false, "nothing was started");
  assert.equal(emptyApi.languageNotice, "", "no status is announced for a no-op");
  assert.equal(empty.historyCalls().length, 0, "an empty room is never backfilled");

  // A room where nobody has finished speaking yet: a LIVE turn gets its own pass when it
  // finalizes, so a history request here could only waste a request.
  const liveOnly = await mountRoom({ language: "bn", serverTurns: [LIVE_TURN] });
  await liveOnly.api().open(ROOM);
  await settle();
  liveOnly.rerender();
  assert.equal(liveOnly.historyCalls().length, 0, "a live turn is not a reason to backfill");

  // The same code path still backfills the moment a FINAL turn exists.
  const withHistory = await mountRoom({ language: "bn", serverTurns: [LIVE_TURN, FINAL_TURN] });
  await withHistory.api().open(ROOM);
  await settle();
  withHistory.rerender();
  assert.equal(withHistory.historyCalls().length, 1, "finalized history is still prepared");
});
