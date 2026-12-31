// TOKEN ISSUING, floor alignment, moderation and SFU revocation for group meetings.
import assert from "node:assert/strict";
import test from "node:test";

import { MEETING_STATUS } from "../../src/lib/server/meeting.js";
import { ACTOR, DEFAULT_ID, GROUP_ADMIN, makeService } from "./helpers/fakeMeetingEnv.mjs";

const ROOM = `group-${String(DEFAULT_ID)}`;

test("the default group issues { token, url, roomName } with the SERVER identity", async () => {
  const { service, calls, store } = makeService();
  const result = await service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });

  assert.equal(result.token, "tok-123");
  assert.equal(result.url, "wss://livekit.test");
  assert.equal(result.roomName, ROOM);
  assert.equal(result.canSpeak, false, "a plain member does not hold the floor");

  // identity/metadata are derived from the DATABASE actor, never from the request body
  assert.equal(calls.tokenArgs.identity, String(ACTOR._id));
  assert.equal(calls.tokenArgs.room, ROOM);
  assert.deepEqual(JSON.parse(calls.tokenArgs.metadata), {
    displayName: "Ayesha",
    photoURL: "https://cdn.test/a.png",
    language: "bn",
    canSpeak: false,
    moderator: false,
    // The room mode travels with the token metadata (display data; the group document stays
    // authoritative and a live toggle is broadcast).
    officialMode: true,
  });

  // exactly ONE idempotent LIVE meeting record per group
  assert.equal(store.group_meetings.length, 1);
  assert.equal(store.group_meetings[0].status, MEETING_STATUS.LIVE);
  assert.equal(String(store.group_meetings[0].startedBy), String(ACTOR._id));
});

test("a second join reuses the same live meeting (no duplicate start)", async () => {
  const { service, store } = makeService();
  await service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  await service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  assert.equal(store.group_meetings.length, 1);
});

test("the FLOOR holder is not a mute-all exemption in a Live Show", async () => {
  const { service } = makeService({
    floor: { turnId: 3, speakerId: ACTOR._id, state: "recording" },
  });
  const result = await service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  assert.equal(result.canSpeak, false, "Live Show canSpeak marks moderators, not the spotlight");
});

test("a moderator may speak without the floor", async () => {
  const groupAdmin = makeService({ membership: GROUP_ADMIN });
  const asGroupAdmin = await groupAdmin.service.issueMeetingToken({
    actor: ACTOR,
    groupId: String(DEFAULT_ID),
  });
  assert.equal(asGroupAdmin.canSpeak, true);

  const systemAdmin = makeService({ membership: null });
  const asSystemAdmin = await systemAdmin.service.issueMeetingToken({
    actor: { ...ACTOR, role: "admin" },
    groupId: String(DEFAULT_ID),
  });
  assert.equal(asSystemAdmin.canSpeak, true);
});

test("another member's floor does not make ME a speaker", async () => {
  const { service } = makeService({
    floor: { turnId: 4, speakerId: "someone-else", state: "recording" },
  });
  const result = await service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  assert.equal(result.canSpeak, false);
});

test("an unconfigured server answers 503 instead of minting a token", async () => {
  const { service, calls } = makeService({ configured: false });
  await assert.rejects(
    service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) }),
    (error) => error.status === 503
  );
  assert.equal(calls.token, 0);
});

test("getMeeting reports configuration, floor-derived canSpeak and live participants", async () => {
  const { service } = makeService();
  const idle = await service.getMeeting({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  assert.equal(idle.roomName, ROOM);
  assert.equal(idle.configured, true);
  assert.equal(idle.url, "wss://livekit.test");
  assert.equal(idle.status, MEETING_STATUS.IDLE);
  assert.equal(idle.meeting, null);
  assert.equal(idle.canSpeak, false);
  assert.equal(idle.self.identity, String(ACTOR._id));
  assert.deepEqual(idle.participants, []);

  await service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  const live = await service.getMeeting({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  assert.equal(live.status, MEETING_STATUS.LIVE);
  assert.equal(live.meeting.status, MEETING_STATUS.LIVE);
  assert.equal(live.participants.length, 1);
});

test("endMeeting is moderator-only and force-closes the SFU room", async () => {
  const denied = makeService({ admin: false });
  await assert.rejects(
    denied.service.endMeeting({ actor: ACTOR, groupId: String(DEFAULT_ID) }),
    (error) => error.status === 403
  );

  const allowed = makeService({ admin: true });
  await allowed.service.issueMeetingToken({ actor: ACTOR, groupId: String(DEFAULT_ID) });
  const result = await allowed.service.endMeeting({ actor: ACTOR, groupId: String(DEFAULT_ID) });

  assert.equal(result.status, MEETING_STATUS.ENDED);
  assert.equal(allowed.calls.deleted?.room, ROOM);
  assert.equal(allowed.store.group_meetings[0].status, MEETING_STATUS.ENDED);
});

test("revokeParticipant removes the SFU participant with the meeting room name", async () => {
  const { service, calls } = makeService();
  const result = await service.revokeParticipant({
    groupId: String(DEFAULT_ID),
    userId: String(ACTOR._id),
  });
  assert.equal(result.removed, true);
  assert.equal(calls.removed.room, ROOM);
  assert.equal(calls.removed.identity, String(ACTOR._id));
});

test("muteAllGuests revokes every GUEST microphone in one sweep and skips the host", async () => {
  const { service, calls } = makeService({
    participants: [
      { identity: "host", metadata: JSON.stringify({ canSpeak: true }) },
      { identity: "guest-1", metadata: JSON.stringify({ canSpeak: false }) },
      { identity: "guest-2", metadata: null },
    ],
  });
  const result = await service.muteAllGuests({
    groupId: String(DEFAULT_ID),
    exceptIdentity: "host",
  });
  assert.equal(result.muted, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual(
    calls.permissions.map((call) => call.identity).sort(),
    ["guest-1", "guest-2"]
  );
  assert.deepEqual(calls.permissions[0].sources, ["camera"], "the microphone is revoked");
});

test("muteAllGuests is a safe no-op when nothing is connected", async () => {
  const { service, calls } = makeService({ participants: [] });
  assert.deepEqual(await service.muteAllGuests({ groupId: String(DEFAULT_ID) }), {
    muted: 0,
    skipped: 0,
    room: ROOM,
  });
  assert.equal(calls.permissions.length, 0);
});

test("revocation NEVER throws into the group lifecycle", async () => {
  const { service } = makeService({ removeThrows: true });
  assert.deepEqual(
    await service.revokeParticipant({ groupId: String(DEFAULT_ID), userId: "u1" }),
    { removed: false, reason: "error" }
  );
  assert.deepEqual(await service.revokeParticipant({ groupId: String(DEFAULT_ID) }), {
    removed: false,
    reason: "missing_identity",
  });
});
