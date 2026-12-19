// INTERACTIVE MEET FEATURES: screen-share spotlight, DataChannel reactions, call timer,
// bilingual captions, transcript export, and host allow-guest-mics restoration.
import assert from "node:assert/strict";
import test from "node:test";

import {
  MEETING_DATA_TOPICS,
  REACTION_EMOJIS,
  buildCaptionFeed,
  decodeMeetingReaction,
  encodeMeetingReaction,
  formatCaptionTranscript,
  formatMeetingDuration,
  pickSpotlight,
} from "../../src/lib/client/meeting.js";
import { DEFAULT_ID, makeService } from "./helpers/fakeMeetingEnv.mjs";
import { createGroupWorld } from "./helpers/fakeGroupWorld.mjs";

test("an active screen sharer takes the spotlight over active speakers, unless manually pinned", () => {
  const participants = [
    { identity: "me", name: "Me", screenShareEnabled: false },
    { identity: "alice", name: "Alice", screenShareEnabled: false },
    { identity: "bob", name: "Bob", screenShareEnabled: true },
  ];
  const auto = pickSpotlight({
    participants,
    activeSpeakerIds: ["alice"],
    floorSpeakerId: "alice",
    currentUserId: "me",
  });
  assert.equal(auto.identity, "bob");

  const pinned = pickSpotlight({
    participants,
    activeSpeakerIds: ["alice"],
    pinnedId: "alice",
    currentUserId: "me",
  });
  assert.equal(pinned.identity, "alice");
});

test("reaction DataChannel encoding and decoding validates emojis and topics", () => {
  for (const emoji of REACTION_EMOJIS) {
    const bytes = encodeMeetingReaction(emoji);
    assert.ok(bytes instanceof Uint8Array);
    const decoded = decodeMeetingReaction(bytes, MEETING_DATA_TOPICS.REACTION);
    assert.deepEqual(decoded, { type: "reaction", emoji });
  }
  assert.equal(encodeMeetingReaction("hacked"), null);
  assert.equal(
    decodeMeetingReaction(new TextEncoder().encode(JSON.stringify({ type: "reaction", emoji: "💩" }))),
    null
  );
  assert.equal(decodeMeetingReaction(encodeMeetingReaction("👍"), "other-topic"), null);
  assert.equal(decodeMeetingReaction(new Uint8Array([1, 2, 3])), null);
});

test("formatMeetingDuration renders mm:ss and h:mm:ss cleanly", () => {
  assert.equal(formatMeetingDuration(0), "00:00");
  assert.equal(formatMeetingDuration(-500), "00:00");
  assert.equal(formatMeetingDuration(65000), "01:05");
  assert.equal(formatMeetingDuration(3661000), "1:01:01");
});

test("buildCaptionFeed retains originalText and speakerLanguage for bilingual display and export", () => {
  const turns = [
    {
      turnId: 1,
      speakerId: "u1",
      speakerLanguage: "en",
      state: "final",
      kind: "voice",
      transcript: { originalText: "Welcome everyone", transcriptRevision: 1 },
      translations: { bn: { text: "সবাইকে স্বাগতম", status: "done", mode: "final", revision: 1 } },
      updatedAt: "2026-01-01T10:00:00.000Z",
    },
    {
      turnId: 2,
      speakerId: "u2",
      speakerLanguage: "bn",
      state: "final",
      kind: "voice",
      transcript: { originalText: "ধন্যবাদ", transcriptRevision: 1 },
      translations: {},
      updatedAt: "2026-01-01T10:01:00.000Z",
    },
  ];
  const feed = buildCaptionFeed({ turns, readerLanguage: "bn" });
  assert.equal(feed.length, 2);
  assert.equal(feed[0].text, "সবাইকে স্বাগতম");
  assert.equal(feed[0].originalText, "Welcome everyone");
  assert.equal(feed[0].speakerLanguage, "en");

  const transcript = formatCaptionTranscript({
    feed,
    memberById: [
      { userId: "u1", displayName: "Alice" },
      { userId: "u2", displayName: "Bob" },
    ],
    currentUserId: "u2",
    groupName: "Global Dialogue",
  });
  assert.match(transcript, /Global Dialogue/);
  assert.match(transcript, /Alice: সবাইকে স্বাগতম \(Welcome everyone\)/);
  assert.match(transcript, /You: ধন্যবাদ/);
});

test("meetingService.allowGuestMics restores full publish permissions at the SFU", async () => {
  const { service, calls } = makeService({
    participants: [{ identity: "guest-1" }, { identity: "guest-2" }],
  });
  const res = await service.allowGuestMics({ groupId: String(DEFAULT_ID) });
  assert.equal(res.restored, 2);
  assert.equal(calls.permissions.length, 2);
  assert.ok(calls.permissions[0].sources.includes("microphone"));
  assert.ok(calls.permissions[0].sources.includes("screen_share"));
});

test("groupService.allowGuestMics is admin-only and broadcasts groupAllowMics", async () => {
  const world = createGroupWorld({
    allowGuestMicsImpl: async () => ({ restored: 3, room: "group-x" }),
  });

  await assert.rejects(
    () => world.service.allowGuestMics({ actor: world.speaker, groupId: world.groupId }),
    (err) => err.status === 403
  );
  assert.equal(world.events.length, 0);

  const ok = await world.service.allowGuestMics({ actor: world.admin, groupId: world.groupId });
  assert.equal(ok.restored, 3);
  assert.equal(ok.broadcast, true);
  assert.equal(world.allowMicsCalls.length, 1);
  assert.equal(world.events.filter((e) => e.event === "groupAllowMics").length, 1);
});
