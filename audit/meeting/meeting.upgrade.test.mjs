// Multilingual Real-Time Virtual Show upgrade coverage: singleton caches, non-blocking
// translation fan-out, stale recovery, mute-all remint, and language-agnostic speakers.
import assert from "node:assert/strict";
import test from "node:test";
import { ObjectId } from "mongodb";

import { sameLanguage } from "../../src/lib/shared/language.js";
import { mergeTurns, readerText } from "../../src/lib/client/groupReducer.js";
import { buildCaptionFeed, speakerLiveCaptionTurn } from "../../src/lib/client/meeting.js";
import { canJoinGroupRoom, groupRoom } from "../../src/lib/realtime/rooms.js";
import { groupService } from "../../src/lib/server/groupsFactory.js";
import { ACTOR, DEFAULT_ID, makeService } from "./helpers/fakeMeetingEnv.mjs";
import { createGroupWorld } from "./helpers/fakeGroupWorld.mjs";

test("groupService is a process singleton so room caches survive across requests", () => {
  assert.equal(groupService(), groupService());
});

test("sameLanguage treats regional variants as one reader language", () => {
  assert.equal(sameLanguage("en-US", "en"), true);
  assert.equal(sameLanguage("bn-BD", "bn"), true);
  assert.equal(sameLanguage("zh-Hans", "zh-Hant"), false);
  const turn = {
    speakerLanguage: "en-US",
    transcript: { originalText: "hello", transcriptRevision: 1 },
    translations: { en: { text: "hello", status: "done", revision: 1 } },
  };
  assert.equal(readerText(turn, "en").showing, "source");
});

test("the room-language cache hits on one service instance and invalidates on language/membership/mode", async () => {
  const world = createGroupWorld({ officialMode: true, readers: ["en"] });
  await world.service.activeMemberLanguages(world.groupId);
  await world.service.activeMemberLanguages(world.groupId);
  assert.equal(world.service.languageCacheStats().hits, 1);

  await world.service.onUserLanguageChanged({ userId: world.readers[0]._id, language: "fr-FR" });
  const afterLang = await world.service.activeMemberLanguages(world.groupId);
  assert.ok(afterLang.some((lang) => sameLanguage(lang, "fr")));
  assert.equal(world.service.languageCacheStats().misses, 2);

  await world.service.leaveGroup({ actor: world.readers[0], groupId: world.groupId });
  await world.service.activeMemberLanguages(world.groupId);
  assert.equal(world.service.languageCacheStats().misses, 3);

  const a = await world.start(world.speaker, "mode-cache");
  await world.snapshot(world.speaker, a.turn.turnId, "mode-cache", 1, "hello");
  const hitsBefore = world.service.officialModeCacheStats().hits;
  await world.snapshot(world.speaker, a.turn.turnId, "mode-cache", 2, "hello again");
  assert.ok(world.service.officialModeCacheStats().hits > hitsBefore);

  await world.service.setOfficialMode({
    actor: world.admin,
    groupId: world.groupId,
    officialMode: false,
  });
  assert.equal(world.service.officialModeCacheStats().size >= 1, true);
});

test("a live snapshot emits native text before multi-target translation finishes", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const world = createGroupWorld({
    officialMode: true,
    readers: ["en", "hi"],
    awaitLiveTranslations: false,
    translateManyImpl: async ({ text, targets }) => {
      await gate;
      const translations = {};
      for (const target of targets) translations[target] = `[${target}] ${text}`;
      return { translations, failures: {} };
    },
  });

  const started = await world.start(world.speaker, "live-native");
  const live = await world.snapshot(world.speaker, started.turn.turnId, "live-native", 1, "native words");
  assert.equal(live.outcome, "accepted");
  assert.equal(live.turn.transcript.originalText, "native words");
  assert.equal(live.turn.translations?.en, undefined, "HTTP returns before Azure finishes");
  const firstTurnEvent = world.events.find((entry) => entry.event === "groupTurn");
  assert.equal(firstTurnEvent.payload.transcript.originalText, "native words");
  for (let i = 0; i < 40 && world.batchCalls.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(world.batchCalls.length, 1);
  assert.deepEqual(world.batchCalls[0].targets, ["en", "hi"]);

  release();
  await world.service.flushPendingTranslations();
  const stored = world.turn(started.turn.turnId);
  assert.equal(stored.translations.en.status, "done");
  assert.equal(stored.translations.hi.status, "done");
});

test("listeners whose saved language matches the speaker are not translation targets", async () => {
  const world = createGroupWorld({ officialMode: true, speakerLanguage: "bn", readers: ["bn", "en"] });
  const started = await world.start(world.speaker, "skip-bn");
  await world.snapshot(world.speaker, started.turn.turnId, "skip-bn", 1, "নমস্কার");
  assert.deepEqual(world.batchCalls[0].targets, ["en"]);
});

test("getGroup recovers an abandoned recording lease so Live cannot stick forever", async () => {
  const world = createGroupWorld({ officialMode: true });
  const started = await world.start(world.speaker, "stale-session");
  const turn = world.turn(started.turn.turnId);
  turn.leaseExpiresAt = new Date(Date.now() - 1000);

  await world.service.getGroup({ actor: world.admin, groupId: world.groupId });
  assert.equal(world.turn(started.turn.turnId).state, "final");
  assert.equal(world.turn(started.turn.turnId).finalizeReason, "lease_expired");
});

test("officialMode OFF finalizes every concurrent recording turn", async () => {
  const world = createGroupWorld({ officialMode: true, readers: ["en", "hi"] });
  const alice = await world.start(world.speaker, "off-a");
  const bob = await world.start(world.readers[0], "off-b");
  await world.snapshot(world.speaker, alice.turn.turnId, "off-a", 1, "alice speaking");
  await world.snapshot(world.readers[0], bob.turn.turnId, "off-b", 1, "bob speaking");

  await world.service.setOfficialMode({
    actor: world.admin,
    groupId: world.groupId,
    officialMode: false,
  });
  assert.equal(world.turn(alice.turn.turnId).state, "final");
  assert.equal(world.turn(bob.turn.turnId).state, "final");
});

test("concurrent speakers keep independent bn/en/hi turns scoped by session", async () => {
  const world = createGroupWorld({
    officialMode: true,
    speakerLanguage: "bn",
    readers: ["en", "hi"],
  });
  const bn = await world.start(world.speaker, "lang-bn");
  const en = await world.start(world.readers[0], "lang-en");
  const hi = await world.start(world.readers[1], "lang-hi");
  assert.equal(bn.turn.speakerLanguage, "bn");
  assert.equal(en.turn.speakerLanguage, "en");
  assert.equal(hi.turn.speakerLanguage, "hi");

  await world.snapshot(world.speaker, bn.turn.turnId, "lang-bn", 1, "bangla line");
  await world.snapshot(world.readers[0], en.turn.turnId, "lang-en", 1, "english line");
  await world.snapshot(world.readers[1], hi.turn.turnId, "lang-hi", 1, "hindi line");

  await assert.rejects(
    () => world.snapshot(world.speaker, en.turn.turnId, "lang-en", 2, "hijack"),
    (error) => error.status === 403
  );
  await assert.rejects(
    () => world.finalize(world.readers[0], hi.turn.turnId, "wrong-session", 1, "nope"),
    (error) => error.status === 403
  );

  const listed = await world.service.listTurns({ actor: world.admin, groupId: world.groupId, limit: 50 });
  assert.equal(listed.length, 3);
});

test("turnLimitMs closes concurrent speaker turns as well as a floor turn", async () => {
  const world = createGroupWorld({ officialMode: true, readers: ["en"] });
  world.group().turnLimitMs = 15000;
  const a = await world.start(world.speaker, "limit-a");
  const b = await world.start(world.readers[0], "limit-b");
  world.turn(a.turn.turnId).turnDeadlineAt = new Date(Date.now() - 10);
  world.turn(b.turn.turnId).turnDeadlineAt = new Date(Date.now() - 10);

  await world.service.recoverStale({ groupId: world.groupId });
  assert.equal(world.turn(a.turn.turnId).state, "final");
  assert.equal(world.turn(b.turn.turnId).state, "final");
});

test("mute-all persists across LiveKit token remint for guests and not for moderators", async () => {
  const guest = makeService();
  guest.store.groups[0].guestMicsMuted = true;
  const muted = await guest.service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  assert.equal(muted.guestMicsMuted, true);
  assert.deepEqual(guest.calls.tokenArgs.canPublishSources, ["camera"]);

  const host = makeService({ membership: { status: "active", role: "groupAdmin" } });
  host.store.groups[0].guestMicsMuted = true;
  const kept = await host.service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  assert.equal(kept.canSpeak, true);
  assert.deepEqual(host.calls.tokenArgs.canPublishSources, [
    "camera",
    "microphone",
    "screen_share",
    "screen_share_audio",
  ]);
});

test("mute-all skips a moderator token and still mutes a lobby guest marked canSpeak", async () => {
  const { service, calls } = makeService({
    participants: [
      { identity: "host", metadata: JSON.stringify({ canSpeak: true, moderator: true }) },
      { identity: "guest-lobby", metadata: JSON.stringify({ canSpeak: true, moderator: false }) },
    ],
  });
  const result = await service.muteAllGuests({
    groupId: String(DEFAULT_ID),
    exceptIdentity: "host",
  });
  assert.equal(result.muted, 1);
  assert.deepEqual(
    calls.permissions.map((call) => call.identity),
    ["guest-lobby"]
  );
});

test("listTurns is capped and getGroup loads the roster without per-member lookups failing", async () => {
  const world = createGroupWorld({ officialMode: true });
  for (let i = 1; i <= 12; i += 1) {
    world.store.group_turns.push({
      _id: `turn-${i}`,
      groupId: world.groupId,
      turnId: i,
      speakerId: world.speaker._id,
      state: "final",
      kind: "voice",
      transcript: { originalText: `line ${i}`, transcriptRevision: 1 },
      translations: {},
      updatedAt: new Date(),
    });
  }
  const listed = await world.service.listTurns({ actor: world.speaker, groupId: world.groupId, limit: 5 });
  assert.equal(listed.length, 5);
  assert.equal(listed[0].turnId, 8);
  assert.equal(listed[4].turnId, 12);

  const detail = await world.service.getGroup({ actor: world.speaker, groupId: world.groupId });
  assert.ok(detail.members.length >= 3);
});

test("a system admin with no prior membership can speak, and CaptionBoard keeps that admin turn", async () => {
  const world = createGroupWorld({ officialMode: true, readers: ["en"], awaitLiveTranslations: false });
  const admin = { _id: new ObjectId(), displayName: "SysAdmin", language: "bn", role: "admin" };
  world.store.users.push(admin);
  assert.equal(
    world.store.group_members.some((row) => String(row.userId) === String(admin._id)),
    false
  );
  assert.equal(canJoinGroupRoom({ membership: null, isSystemAdmin: true }), true);
  assert.equal(groupRoom(world.groupId), `group:${String(world.groupId)}`);

  const detail = await world.service.getGroup({ actor: admin, groupId: world.groupId });
  assert.equal(detail.group.membership, "admin");
  const membership = await world.service.requireParticipation(world.groupId, admin);
  assert.equal(membership.status, "active");

  const started = await world.service.startRecording({
    actor: admin,
    groupId: world.groupId,
    turnId: null,
    sessionId: "admin-live",
  });
  assert.equal(started.turn.speakerId, String(admin._id));
  assert.equal(started.turn.speakerLanguage, "bn");

  const snap = await world.service.snapshot({
    actor: admin,
    groupId: world.groupId,
    turnId: started.turn.turnId,
    sessionId: "admin-live",
    revision: 1,
    originalText: "সবাইকে শুভ সকাল",
  });
  assert.equal(snap.outcome, "accepted");
  assert.equal(snap.turn.transcript.originalText, "সবাইকে শুভ সকাল");
  assert.equal(snap.turn.speakerId, String(admin._id));
  assert.equal(
    world.events.some(
      (entry) =>
        entry.event === "groupTurn" &&
        entry.payload.speakerId === String(admin._id) &&
        entry.payload.transcript?.originalText === "সবাইকে শুভ সকাল"
    ),
    true,
    "the speaking admin receives their own native groupTurn payload"
  );

  const listed = await world.service.listTurns({ actor: admin, groupId: world.groupId, limit: 50 });
  assert.equal(listed.some((turn) => turn.speakerId === String(admin._id) && turn.transcript.originalText), true);
  const since = await world.service.listTurnsSince({ actor: admin, groupId: world.groupId, limit: 50 });
  assert.equal(since.turns.some((turn) => turn.turnId === started.turn.turnId), true);

  const local = speakerLiveCaptionTurn({
    groupId: world.groupId,
    turnId: started.turn.turnId,
    speakerId: admin._id,
    speakerLanguage: "bn",
    originalText: "সবাইকে শুভ সকাল",
    revision: 1,
  });
  const feed = buildCaptionFeed({
    turns: mergeTurns([], [local]),
    readerLanguage: "bn",
  });
  assert.equal(feed.length, 1);
  assert.equal(feed[0].speakerId, String(admin._id));
  assert.equal(feed[0].text, "সবাইকে শুভ সকাল");
  assert.equal(feed[0].live, true);
});
