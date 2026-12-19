// 50-PERSON SCALE — the room target-language cache and the client caption board feed.
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCaptionFeed,
  officialModeLabel,
  readingLanguageLabel,
} from "../../src/lib/client/meeting.js";
import { DELETED_MESSAGE_PLACEHOLDER } from "../../src/lib/shared/messages.js";
import { createGroupWorld } from "./helpers/fakeGroupWorld.mjs";

test("the room language lookup is cached, then invalidated by history-language immediately", async () => {
  const world = createGroupWorld({ officialMode: true, readers: ["en"] });
  const first = await world.service.activeMemberLanguages(world.groupId);
  assert.deepEqual(first, ["bn", "en"]);
  const second = await world.service.activeMemberLanguages(world.groupId);
  assert.deepEqual(second, first);

  let stats = world.service.languageCacheStats();
  assert.equal(stats.misses, 1, "the first lookup scans the database");
  assert.equal(stats.hits, 1, "the next live snapshot is a cache HIT");

  // One-tap language switch: a NEW reading language must be visible immediately, not after a TTL.
  const reader = world.readers[0];
  await world.service.generateHistoryLanguage({
    actor: reader,
    groupId: world.groupId,
    language: "fr",
    limit: 1,
  });
  const third = await world.service.activeMemberLanguages(world.groupId);
  assert.ok(third.includes("fr"), "the new reading language reaches the room at once");
  stats = world.service.languageCacheStats();
  assert.equal(stats.misses, 2, "history-language invalidated the entry");

  // Leaving the room invalidates it too, so a departed reader stops costing translations.
  await world.service.leaveGroup({ actor: reader, groupId: world.groupId });
  await world.service.activeMemberLanguages(world.groupId);
  assert.equal(world.service.languageCacheStats().misses, 3);
});

test("concurrent live snapshots reuse the cached language set", async () => {
  const world = createGroupWorld({ officialMode: true, readers: ["en", "hi"] });
  const a = await world.start(world.speaker, "cache-a");
  await world.snapshot(world.speaker, a.turn.turnId, "cache-a", 1, "first words");
  const missesAfterFirst = world.service.languageCacheStats().misses;
  await world.snapshot(world.speaker, a.turn.turnId, "cache-a", 2, "more words");
  await world.snapshot(world.speaker, a.turn.turnId, "cache-a", 3, "even more words");
  const stats = world.service.languageCacheStats();
  assert.equal(stats.misses, missesAfterFirst, "later snapshots never re-scan the roster");
  assert.ok(stats.hits >= 2);
});

test("the caption board shows VOICE turns only, in the viewer's language, live or final", () => {
  const turns = [
    {
      turnId: 1,
      speakerId: "a",
      state: "final",
      kind: "voice",
      transcript: { originalText: "hello", transcriptRevision: 1 },
      translations: { bn: { text: "নমস্কার", status: "done", mode: "final", revision: 1 } },
    },
    {
      turnId: 2,
      speakerId: "b",
      state: "recording",
      kind: "voice",
      transcript: { originalText: "live words" },
    },
    { turnId: 3, speakerId: "a", state: "final", kind: "text", transcript: { originalText: "typed" } },
    {
      turnId: 4,
      speakerId: "a",
      state: "final",
      kind: "voice",
      isDeleted: true,
      transcript: { originalText: "gone" },
    },
    // A thin realtime payload can carry the tombstone TEXT without the flag yet.
    {
      turnId: 5,
      speakerId: "c",
      state: "final",
      kind: "voice",
      transcript: { originalText: DELETED_MESSAGE_PLACEHOLDER },
    },
    // ...and an empty/whitespace live turn must never create a blank caption line.
    {
      turnId: 6,
      speakerId: "c",
      state: "recording",
      kind: "voice",
      transcript: { originalText: "   " },
    },
    // A duplicated delivery of the SAME turn must render ONCE (no stacked duplicate rows).
    {
      turnId: 1,
      speakerId: "a",
      state: "final",
      kind: "voice",
      transcript: { originalText: "hello", transcriptRevision: 1 },
      translations: { bn: { text: "নমস্কার", status: "done", mode: "final", revision: 1 } },
    },
  ];
  const feed = buildCaptionFeed({ turns, readerLanguage: "bn" });
  assert.equal(feed.length, 2, "typed, deleted, tombstone, empty and duplicate turns are dropped");
  assert.equal(feed[0].text, "নমস্কার");
  assert.equal(feed[0].translated, true);
  assert.equal(feed[0].live, false);
  assert.equal(feed[1].text, "live words");
  assert.equal(feed[1].live, true);
  assert.equal(feed[1].translated, false);

  assert.equal(officialModeLabel({ officialMode: true }), "Live translation: ON");
  assert.equal(officialModeLabel({ officialMode: false }), "Live translation: OFF");
});

// ---- STATIC LANGUAGE LABEL (no in-call dropdown/picker) --------------------------------
test("the caption language label is READ-ONLY: the DB language, uppercase, EN on first paint", () => {
  assert.equal(readingLanguageLabel("bn"), "BN");
  assert.equal(readingLanguageLabel(" en "), "EN");
  assert.equal(readingLanguageLabel("bn-BD"), "BN-BD");
  assert.equal(readingLanguageLabel(""), "EN");
  assert.equal(readingLanguageLabel(null), "EN");
  assert.equal(readingLanguageLabel(undefined), "EN");
  // The label is a formatter only: it never mutates the stored language.
  const stored = "hi";
  assert.equal(readingLanguageLabel(stored), "HI");
  assert.equal(stored, "hi");
});
