// PURE client logic (part 1): floor/active-speaker merge, ranking, mic gating, helpers.
import assert from "node:assert/strict";
import test from "node:test";

import {
  MEETING_STATUS,
  canPublishAudio,
  isSpeakingParticipant,
  meetingStatusLabel,
  parseParticipantMetadata,
  pickPrimarySpeaker,
  rankMeetingParticipants,
  resolveMicPolicy,
  resolveSpeakingIds,
} from "../../src/lib/client/meeting.js";

test("the speaking set is LiveKit's active speakers UNION the floor holder", () => {
  assert.deepEqual(resolveSpeakingIds({ activeSpeakerIds: ["a", "b"], floorSpeakerId: "c" }), [
    "a",
    "b",
    "c",
  ]);
  assert.deepEqual(resolveSpeakingIds({ activeSpeakerIds: ["a"], floorSpeakerId: "a" }), ["a"]);
  assert.deepEqual(resolveSpeakingIds({ activeSpeakerIds: [], floorSpeakerId: null }), []);
});

test("the floor holder is highlighted even before their microphone connects", () => {
  assert.equal(
    isSpeakingParticipant({ identity: "c", activeSpeakerIds: [], floorSpeakerId: "c" }),
    true
  );
  assert.equal(
    isSpeakingParticipant({ identity: "z", activeSpeakerIds: ["a"], floorSpeakerId: "c" }),
    false
  );
});

test("the floor holder is the primary speaker; otherwise the first active speaker", () => {
  assert.equal(pickPrimarySpeaker({ activeSpeakerIds: ["a"], floorSpeakerId: "c" }), "c");
  assert.equal(pickPrimarySpeaker({ activeSpeakerIds: ["a", "b"], floorSpeakerId: null }), "a");
  assert.equal(pickPrimarySpeaker({}), null);
});

test("speaking is floor-holder OR moderator - never a plain listener", () => {
  assert.equal(canPublishAudio({ holdsFloor: true }), true);
  assert.equal(canPublishAudio({ isAdmin: true }), true);
  assert.equal(canPublishAudio({ holdsFloor: false, isAdmin: false }), false);
  assert.equal(canPublishAudio(), false);
});

test("ranking is stable: speaking first, then self, then the rest", () => {
  const ranked = rankMeetingParticipants({
    participants: [{ identity: "p1" }, { identity: "p2" }, { identity: "me" }, { identity: "p3" }],
    activeSpeakerIds: [],
    floorSpeakerId: "p3",
    currentUserId: "me",
  });
  assert.deepEqual(ranked.map((p) => p.identity), ["p3", "me", "p1", "p2"]);
});

test("a spotlighted participant is pinned to the front", () => {
  const ranked = rankMeetingParticipants({
    participants: [{ identity: "a" }, { identity: "b" }, { identity: "c" }],
    activeSpeakerIds: ["c"],
    floorSpeakerId: null,
    currentUserId: "a",
    focusIdentity: "b",
  });
  assert.equal(ranked[0].identity, "b");
});

test("ANY joined participant may unmute - the floor is no longer a mic lock", () => {
  assert.deepEqual(resolveMicPolicy({ participant: true }), {
    allowed: true,
    shouldMute: false,
    openCall: false,
    floorRequired: false,
    notice: "",
  });
  // The same is true before the show starts (lobby): a plain open call.
  assert.deepEqual(resolveMicPolicy({ participant: true, officialMode: false }), {
    allowed: true,
    shouldMute: false,
    openCall: true,
    floorRequired: false,
    notice: "",
  });
});

test("a NON-participant is refused the microphone WITH a reason", () => {
  const refused = resolveMicPolicy({ participant: false });
  assert.equal(refused.allowed, false);
  assert.equal(refused.shouldMute, true);
  assert.match(refused.notice, /Join the group/);
});

test("participant metadata is parsed defensively", () => {
  assert.deepEqual(parseParticipantMetadata('{"displayName":"A"}'), { displayName: "A" });
  assert.deepEqual(parseParticipantMetadata({ displayName: "A" }), { displayName: "A" });
  assert.deepEqual(parseParticipantMetadata("not json"), {});
  assert.deepEqual(parseParticipantMetadata(null), {});
});

test("status labels are human readable", () => {
  assert.equal(meetingStatusLabel(MEETING_STATUS.CONNECTED), "Connected");
  assert.equal(meetingStatusLabel(MEETING_STATUS.IDLE), "Not joined");
  assert.equal(meetingStatusLabel(MEETING_STATUS.UNSUPPORTED), "Not supported");
});
