// Group video meetings (SFU / LiveKit) — server-authoritative service.
//
// DESIGN NOTES
// - Meetings are enabled for EXACTLY ONE group: the canonical Global Dialogue default group
//   (see defaultGroup.js). Every operation asserts that FIRST, so a non-default room can
//   never mint a token, never read a meeting snapshot and never be ended.
// - Authorization is the SAME membership policy as the rest of the group product:
//   `requireParticipation` (active member OR system admin) is INJECTED from groups.js so
//   there is one implementation, not two that can drift.
// - Speaking is aligned with the existing FLOOR: `canSpeak` is true for the current floor
//   holder and for group/system admins (who may always moderate by voice). Everyone else
//   joins able to see and hear, but muted.
// - Credentials never leave the server: `issueToken` is injected (the real implementation
//   mints an HS256 JWT locally), and only `{ token, url, roomName }` reaches the client.
// - Side-band SFU admin calls (remove/delete/list) are BEST-EFFORT: the group lifecycle must
//   never fail because the SFU is unreachable.
import { ObjectId } from "mongodb";
import { ApiError } from "./http.js";
import { DEFAULT_GROUP_ONLY_MESSAGE, resolveDefaultGroupId } from "./defaultGroup.js";
import {
  buildParticipantMetadata,
  describeConfigFailure,
  meetingRoomName,
  readLivekitConfig,
  summarizeConfigProblems,
} from "./livekitToken.js";
import { canActAsGroupAdmin, privilegeRank } from "./roles.js";

export const MEETING_STATUS = { IDLE: "idle", LIVE: "live", ENDED: "ended" };

export const publicMeeting = (doc) =>
  doc
    ? {
        groupId: String(doc.groupId),
        roomName: doc.roomName || null,
        status: doc.status,
        startedBy: doc.startedBy != null ? String(doc.startedBy) : null,
        startedAt: doc.startedAt || null,
        endedBy: doc.endedBy != null ? String(doc.endedBy) : null,
        endedAt: doc.endedAt || null,
        updatedAt: doc.updatedAt || null,
      }
    : null;

export const publicFloorBrief = (floor) => ({
  turnId: floor?.turnId ?? null,
  speakerId: floor?.speakerId != null ? String(floor.speakerId) : null,
  state: floor?.state || "idle",
});

const toOid = (value) => {
  if (!value) return null;
  if (value instanceof ObjectId) return value;
  try {
    return new ObjectId(String(value));
  } catch {
    return null;
  }
};

// The ONE rule that aligns speaking with the group's floor:
//   the current floor holder speaks, and a group/system admin is always permitted to speak.
// Everyone else joins as a listener (muted) while retaining full video/audio subscription.
export const canSpeakInMeeting = ({ actorId, floor, user, membership }) =>
  String(floor?.speakerId ?? "") === String(actorId ?? "") ||
  canActAsGroupAdmin({ actorRank: privilegeRank({ user, membership }) });

export const createMeetingService = ({
  getDB,
  getIO = () => null,
  now = () => new Date(),
  // Injected from groups.js: the SAME membership policy as every other group action.
  requireParticipation,
  requireGroupAdmin,
  // Injected adapter: ({ apiKey, apiSecret, identity, name, metadata, room, nowMs }) => token
  issueToken,
  // Best-effort SFU administration (no-ops / undefined in tests).
  removeParticipant = null,
  deleteRoom = null,
  listParticipants = null,
  // Overridable for tests; defaults read the real server configuration.
  readConfig = readLivekitConfig,
  roomNameFor = meetingRoomName,
  resolveDefaultId = resolveDefaultGroupId,
}) => {
  const col = async (name) => (await getDB()).collection(name);
  const emit = (room, event, payload) => {
    try {
      return getIO?.()?.to(room)?.emit(event, payload);
    } catch {
      return null;
    }
  };

  // GATE #1 (before any other work): the target group MUST be the default Global Dialogue
  // group. Checked first so a rejected call cannot mint a token, read a snapshot, or learn
  // anything about the SFU.
  const assertMeetingGroup = async (groupId) => {
    if (!groupId) throw new ApiError(400, "Group ID is required.");
    const defaultId = await resolveDefaultId(await getDB());
    if (!defaultId || String(defaultId) !== String(groupId)) {
      throw new ApiError(403, DEFAULT_GROUP_ONLY_MESSAGE);
    }
    return toOid(groupId);
  };

  const loadGroup = async (groupId) => {
    const gid = toOid(groupId);
    if (!gid) throw new ApiError(400, "Invalid group ID.");
    const group = await (await col("groups")).findOne({ _id: gid });
    if (!group) throw new ApiError(404, "Group not found.");
    return group;
  };

  // Read-only meeting snapshot, used by the panel before joining (and for "who is in the
  // room" when the admin API is configured).
  async function getMeeting({ actor, groupId }) {
    await assertMeetingGroup(groupId);
    const membership = await requireParticipation(groupId, actor);
    const group = await loadGroup(groupId);
    const gid = toOid(groupId);
    const cfg = readConfig();

    const live = await (await col("group_meetings")).findOne(
      { groupId: gid, status: MEETING_STATUS.LIVE },
      { sort: { startedAt: -1 } }
    );

    let present = [];
    if (live && typeof listParticipants === "function") {
      try {
        const result = await listParticipants({ room: live.roomName || roomNameFor(groupId) });
        present = Array.isArray(result?.participants) ? result.participants : [];
      } catch {
        present = [];
      }
    }

    return {
      groupId: String(groupId),
      roomName: roomNameFor(groupId),
      configured: cfg.configured,
      // The WS URL is public information, but it is served from HERE so no LIVEKIT_* value
      // ever has to be inlined into the browser bundle.
      url: cfg.configured ? cfg.url : null,
      status: live ? MEETING_STATUS.LIVE : MEETING_STATUS.IDLE,
      meeting: publicMeeting(live),
      // WHY a meeting cannot be joined, expressed as NAMES only (never values/secrets), so the
      // panel can say something truthful instead of failing at connect time.
      config: {
        configured: cfg.configured,
        ...summarizeConfigProblems(cfg),
      },
      floor: publicFloorBrief(group.floor),
      canSpeak: canSpeakInMeeting({
        actorId: actor._id,
        floor: group.floor,
        user: actor,
        membership,
      }),
      self: {
        identity: String(actor._id),
        displayName: actor.displayName ?? null,
        photoURL: actor.photoURL ?? null,
        language: actor.language ?? null,
      },
      participants: present,
    };
  }

  // Mint a join token. Also opens the (idempotent) live meeting record.
  async function issueMeetingToken({ actor, groupId }) {
    await assertMeetingGroup(groupId);
    const membership = await requireParticipation(groupId, actor);
    const group = await loadGroup(groupId);
    const gid = toOid(groupId);
    const cfg = readConfig();
    if (!cfg.configured) {
      // Named, non-sensitive diagnosis ("missing: LIVEKIT_URL") plus a stable code, so the
      // client never has to guess and no secret can ever appear in the response.
      throw new ApiError(503, describeConfigFailure(cfg), { code: "livekit_not_configured" });
    }

    const ts = now();
    const roomName = roomNameFor(groupId);
    // One LIVE meeting per group: a second join reuses the same record.
    const meeting = await (await col("group_meetings")).findOneAndUpdate(
      { groupId: gid, status: MEETING_STATUS.LIVE },
      {
        $setOnInsert: { startedBy: actor._id, startedAt: ts, createdAt: ts },
        $set: { roomName, updatedAt: ts },
      },
      { upsert: true, returnDocument: "after" }
    );

    const canSpeak = canSpeakInMeeting({
      actorId: actor._id,
      floor: group.floor,
      user: actor,
      membership,
    });
    const metadata = buildParticipantMetadata({
      displayName: actor.displayName ?? null,
      photoURL: actor.photoURL ?? null,
      language: actor.language ?? null,
      canSpeak,
    });

    const token = await issueToken({
      apiKey: cfg.apiKey,
      apiSecret: cfg.apiSecret,
      // The AUTHORITATIVE identity is the Mongo user id - never a body/query value.
      identity: String(actor._id),
      name: actor.displayName || "Member",
      metadata,
      room: roomName,
      nowMs: ts.getTime(),
    });

    emit(`group:${groupId}`, "groupMeeting", {
      groupId: String(groupId),
      status: MEETING_STATUS.LIVE,
      roomName,
      canSpeak,
      speakerId: group.floor?.speakerId != null ? String(group.floor.speakerId) : null,
      startedAt: meeting?.startedAt || ts,
    });

    // The client receives the URL alongside the token, so LIVEKIT_* stays server-side.
    return {
      token,
      url: cfg.url,
      roomName,
      canSpeak,
      floor: publicFloorBrief(group.floor),
      startedAt: meeting?.startedAt || ts,
    };
  }

  // End the meeting (moderator only): marks the record ended and force-disconnects the room.
  async function endMeeting({ actor, groupId }) {
    await assertMeetingGroup(groupId);
    await requireGroupAdmin(groupId, actor);
    const gid = toOid(groupId);
    const ts = now();
    const roomName = roomNameFor(groupId);

    const ended = await (await col("group_meetings")).findOneAndUpdate(
      { groupId: gid, status: MEETING_STATUS.LIVE },
      { $set: { status: MEETING_STATUS.ENDED, endedBy: actor._id, endedAt: ts, updatedAt: ts } },
      { returnDocument: "after" }
    );

    // Best-effort: deleting the SFU room disconnects every participant at once.
    if (typeof deleteRoom === "function") {
      try {
        await deleteRoom({ room: ended?.roomName || roomName });
      } catch {
        // the meeting is already closed in the database; the SFU will drain the room
      }
    }

    emit(`group:${groupId}`, "groupMeeting", {
      groupId: String(groupId),
      status: MEETING_STATUS.ENDED,
      roomName: ended?.roomName || roomName,
      endedBy: String(actor._id),
    });

    return { status: MEETING_STATUS.ENDED, meeting: publicMeeting(ended), roomName };
  }

  // Membership removal / leave: drop the participant from the SFU room too.
  // Never throws - the group action must succeed even when the SFU is unreachable.
  async function revokeParticipant({ groupId, userId }) {
    if (typeof removeParticipant !== "function") return { removed: false, reason: "unsupported" };
    if (!groupId || !userId) return { removed: false, reason: "missing_identity" };
    try {
      const result = await removeParticipant({
        room: roomNameFor(groupId),
        identity: String(userId),
      });
      return { removed: Boolean(result?.ok), reason: result?.reason ?? null };
    } catch {
      return { removed: false, reason: "error" };
    }
  }

  return {
    getMeeting,
    issueMeetingToken,
    endMeeting,
    revokeParticipant,
    // Exposed for callers/tests that need the gate on its own.
    assertMeetingGroup,
  };
};
