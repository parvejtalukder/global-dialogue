// AUTOMATED VIRTUAL SHOW — official mode (Live Show <-> pre-show lobby) and CONCURRENT,
// speaker-scoped speaking turns (no rigid floor hand-off).
import assert from "node:assert/strict";
import test from "node:test";

import { defaultOfficialMode, officialModeOf } from "../../src/lib/server/officialMode.js";
import { createGroupWorld } from "./helpers/fakeGroupWorld.mjs";

// ---- OFFICIAL MODE -------------------------------------------------------------------
test("a group without the field defaults to LIVE SHOW (translation must not silently stop)", () => {
  assert.equal(officialModeOf({}), true);
  assert.equal(officialModeOf({ officialMode: false }), false);
  assert.equal(defaultOfficialMode({}), true);
  assert.equal(defaultOfficialMode({ GROUP_OFFICIAL_MODE_DEFAULT: "false" }), false);
  assert.equal(defaultOfficialMode({ GROUP_OFFICIAL_MODE_DEFAULT: "1" }), true);
});

test("an ADMIN toggles officialMode OFF and ON; the change is persisted and broadcast", async () => {
  const world = createGroupWorld({ officialMode: true });

  const off = await world.service.setOfficialMode({
    actor: world.admin,
    groupId: world.groupId,
    officialMode: false,
  });
  assert.equal(off.changed, true);
  assert.equal(off.officialMode, false);
  assert.equal(world.group().officialMode, false);
  assert.equal(
    world.events.filter((entry) => entry.event === "groupOfficial").length,
    1,
    "every client learns about the mode change over Socket.IO"
  );

  // Idempotent: asking for the mode the room is already in writes nothing and emits nothing.
  const again = await world.service.setOfficialMode({
    actor: world.admin,
    groupId: world.groupId,
    officialMode: false,
  });
  assert.equal(again.changed, false);
  assert.equal(world.events.filter((entry) => entry.event === "groupOfficial").length, 1);

  const on = await world.service.setOfficialMode({
    actor: world.admin,
    groupId: world.groupId,
    officialMode: true,
  });
  assert.equal(on.changed, true);
  assert.equal(world.group().officialMode, true);
});

test("a NON-admin cannot toggle officialMode (403), and the room is untouched", async () => {
  const world = createGroupWorld({ officialMode: true });
  await assert.rejects(
    () =>
      world.service.setOfficialMode({
        actor: world.speaker,
        groupId: world.groupId,
        officialMode: false,
      }),
    (error) => error.status === 403
  );
  assert.equal(world.group().officialMode, true);
  assert.equal(world.events.length, 0);
});

test("officialMode OFF (pre-show lobby) skips transcription and every provider call", async () => {
  const world = createGroupWorld({ officialMode: false });
  await assert.rejects(
    () => world.start(world.speaker, "session-lobby"),
    (error) => error.status === 409 && error.code === "official_mode_required"
  );
  assert.equal(world.store.group_turns.length, 0, "no voice turn is opened");
  assert.equal(world.batchCalls.length, 0, "no batched Azure request");
  assert.equal(world.singleCalls.length, 0, "no per-language request either");
});

test("a typed message in the pre-show lobby is stored WITHOUT any translation cost", async () => {
  const world = createGroupWorld({ officialMode: false });
  const sent = await world.service.sendGroupText({
    actor: world.speaker,
    groupId: world.groupId,
    originalText: "hello lobby",
  });
  assert.equal(sent.turn.transcript.originalText, "hello lobby");
  assert.deepEqual(sent.turn.translations, {});
  assert.equal(world.batchCalls.length, 0);
  assert.equal(world.singleCalls.length, 0);
});

// ---- ONE-TAP "MUTE ALL GUESTS" -------------------------------------------------------
test("an ADMIN's Mute All sweeps the SFU guests and broadcasts groupMuteAll", async () => {
  const world = createGroupWorld({
    officialMode: true,
    muteAllGuestsImpl: async () => ({ muted: 4, skipped: 1, room: "group-x" }),
  });
  const result = await world.service.muteAllGuests({
    actor: world.admin,
    groupId: world.groupId,
  });
  assert.equal(result.muted, 4);
  assert.equal(result.broadcast, true);
  assert.equal(world.muteAllCalls.length, 1);
  assert.equal(world.muteAllCalls[0].exceptIdentity, String(world.admin._id));
  assert.equal(
    world.events.filter((entry) => entry.event === "groupMuteAll").length,
    1,
    "every client is told to close its own microphone switch"
  );
});

test("a NON-admin cannot Mute All (403) and nothing is broadcast", async () => {
  const world = createGroupWorld({ officialMode: true });
  await assert.rejects(
    () => world.service.muteAllGuests({ actor: world.speaker, groupId: world.groupId }),
    (error) => error.status === 403
  );
  assert.equal(world.events.length, 0);
});

// ---- SHOW -> LOBBY SWITCH IS IMMEDIATE ----------------------------------------------
test("flipping to the lobby stops translation on the VERY NEXT snapshot (native text stays)", async () => {
  const world = createGroupWorld({ officialMode: true });
  const a = await world.start(world.speaker, "switch-session");
  await world.snapshot(world.speaker, a.turn.turnId, "switch-session", 1, "hello show");
  assert.equal(world.batchCalls.length, 1);

  await world.service.setOfficialMode({
    actor: world.admin,
    groupId: world.groupId,
    officialMode: false,
  });
  assert.equal(world.turn(a.turn.turnId).state, "final", "leaving Live Show finalizes the open turn");
  await assert.rejects(
    () => world.snapshot(world.speaker, a.turn.turnId, "switch-session", 2, "hello lobby"),
    (error) => error.status === 403
  );
  assert.equal(world.batchCalls.length, 2, "the closing finalize still translates while the show is on");
  assert.equal(world.batchCalls[1].mode, "final");
});

// ---- CONCURRENT SPEAKERS ------------------------------------------------------------
test("concurrent speakers own speaker-scoped turns without waiting for the floor", async () => {
  const world = createGroupWorld({ officialMode: true, readers: ["en", "hi"] });
  const alice = world.speaker;
  const bob = world.readers[0];

  const a = await world.start(alice, "session-a");
  const b = await world.start(bob, "session-b");
  assert.notEqual(a.turn.turnId, b.turn.turnId, "each speaker gets their OWN turn");
  assert.equal(a.turn.speakerId, String(alice._id));
  assert.equal(b.turn.speakerId, String(bob._id));
  assert.equal(world.group().floor.state, "idle", "no floor hand-off is required");

  const liveA = await world.snapshot(alice, a.turn.turnId, "session-a", 1, "hello from alice");
  const liveB = await world.snapshot(bob, b.turn.turnId, "session-b", 1, "hello from bob");
  assert.equal(liveA.outcome, "accepted");
  assert.equal(liveB.outcome, "accepted");

  // ONE batched provider request per snapshot, carrying every target language.
  assert.equal(world.batchCalls.length, 2);
  assert.deepEqual(world.batchCalls[0].targets, ["en", "hi"]);
  assert.equal(world.singleCalls.length, 0, "the batched path replaces the per-language fan-out");

  // Closing Alice's turn must not block Bob's - the old floor rule would have.
  const finalizedA = await world.finalize(alice, a.turn.turnId, "session-a", 1, "hello from alice");
  assert.equal(finalizedA.outcome, "final");
  const stillB = await world.snapshot(bob, b.turn.turnId, "session-b", 2, "bob is still talking");
  assert.equal(stillB.outcome, "accepted");

  const finalizedB = await world.finalize(bob, b.turn.turnId, "session-b", 2, "bob is still talking");
  assert.equal(finalizedB.outcome, "final");
  // Both turns are attributed to their own speaker and translated independently. Alice speaks
  // Bengali (readers get en/hi); Bob speaks English (readers get bn/hi).
  assert.equal(finalizedA.turn.translations.en.status, "done");
  assert.equal(finalizedB.turn.translations.hi.status, "done");
});

test("a speaker cannot write into ANOTHER speaker's turn (session AND speaker are checked)", async () => {
  const world = createGroupWorld({ officialMode: true });
  const a = await world.start(world.speaker, "session-a");
  await assert.rejects(
    () => world.snapshot(world.readers[0], a.turn.turnId, "session-a", 1, "hijack"),
    (error) => error.status === 403
  );
  await assert.rejects(
    () => world.snapshot(world.speaker, a.turn.turnId, "session-b", 1, "wrong session"),
    (error) => error.status === 403
  );
});
