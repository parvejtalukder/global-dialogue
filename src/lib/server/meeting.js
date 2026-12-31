// Group video meetings (SFU / LiveKit) — server-authoritative service.
//
// DESIGN NOTES
// - Meetings are enabled for EXACTLY ONE group: the canonical Global Dialogue default group
//   (see defaultGroup.js). Every operation asserts that FIRST, so a non-default room can
//   never mint a token, never read a meeting snapshot and never be ended.
// - Authorization is the SAME membership policy as the rest of the group product:
//   `requireParticipation` (active member OR system admin) is INJECTED from groups.js so
//   there is one implementation, not two that can drift.
// - `canSpeak` is true for every participant in the pre-show lobby, and for moderators
//   during a Live Show. Concurrent speakers may still unmute; mute-all skips `moderator`.
//   A reminted token honours `guestMicsMuted` so a reconnect cannot restore a guest mic.
// - Credentials never leave the server: `issueToken` is injected (the real implementation
//   mints an HS256 JWT locally), and only `{ token, url, roomName }` reaches the client.
// - Side-band SFU admin calls (remove/delete/list) are BEST-EFFORT: the group lifecycle must
//   never fail because the SFU is unreachable.
import { ObjectId } from "mongodb";
import { ApiError } from "./http.js";
import { DEFAULT_GROUP_ONLY_MESSAGE, resolveDefaultGroupId } from "./defaultGroup.js";
import {
  DEFAULT_PUBLISH_SOURCES,
  buildParticipantMetadata,
  describeConfigFailure,
  meetingRoomName,
  publishSourcesFor,
  readLivekitConfig,
  summarizeConfigProblems,
} from "./livekitToken.js";
import { canActAsGroupAdmin, privilegeRank } from "./roles.js";
import { officialModeOf } from "./officialMode.js";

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
export const canSpeakInMeeting = ({ actorId, floor, user, membership, officialMode } = {}) => {
  // OPEN CALL (officialMode === false): every joined participant may publish audio.
  if (officialMode === false) return true;
  // LIVE SHOW: concurrent speakers may unmute; `canSpeak` marks moderators so mute-all
  // can skip hosts/admins without treating a floor spotlight as a mute exemption.
  void actorId;
  void floor;
  return canActAsGroupAdmin({ actorRank: privilegeRank({ user, membership }) });
};

// Who may publish the MICROPHONE in a SHOW-MODE room? Everyone who is in the call. The rigid
// single-speaker floor no longer applies (a 50-person panel talks naturally; `muteAllGuests` is
// the moderation tool), so this is informational only and must never be used to force-mute.
// A moderator is still marked as such so the roster can badge them.
export const isModeratorInMeeting = ({ user, membership } = {}) =>
  canActAsGroupAdmin({ actorRank: privilegeRank({ user, membership }) });

export const createMeetingService = ({
  getDB,
  getIO = () => null,
  now = () => new Date(),
  // Injected from groups.js: the SAME membership policy as every other group action.
  requireParticipation,
  requireGroupAdmin,
  recoverStale = null,
  // Injected adapter: ({ apiKey, apiSecret, identity, name, metadata, room, nowMs }) => token
  issueToken,
  // Best-effort SFU administration (no-ops / undefined in tests).
  removeParticipant = null,
  deleteRoom = null,
  listParticipants = null,
  // Overridable for tests; defaults read the real server configuration.
  readConfig = readLivekitConfig,
  roomNameFor = meetingRoomName,
  // Best-effort SFU permission update (LiveKit UpdateParticipant), injected by the factory.
  updateParticipantPermissions = null,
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
    if (typeof recoverStale === "function") {
      await recoverStale({ groupId }).catch(() => {});
    }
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
      // The room mode, so the panel renders the same controls every other client does.
      officialMode: officialModeOf(group),
      guestMicsMuted: group.guestMicsMuted === true,
      canSpeak: canSpeakInMeeting({
        actorId: actor._id,
        floor: group.floor,
        user: actor,
        membership,
        officialMode: officialModeOf(group),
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

    const officialMode = officialModeOf(group);
    const moderator = isModeratorInMeeting({ user: actor, membership });
    const canSpeak = canSpeakInMeeting({
      actorId: actor._id,
      floor: group.floor,
      user: actor,
      membership,
      officialMode,
    });
    const guestMicsMuted = group.guestMicsMuted === true && !moderator;
    const canPublishSources = guestMicsMuted
      ? publishSourcesFor({ officialMode: true, canSpeak: false })
      : [...DEFAULT_PUBLISH_SOURCES];
    const metadata = buildParticipantMetadata({
      displayName: actor.displayName ?? null,
      photoURL: actor.photoURL ?? null,
      language: actor.language ?? null,
      canSpeak,
      officialMode,
      moderator,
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
      canPublishSources,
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
      officialMode,
      guestMicsMuted: group.guestMicsMuted === true,
      canPublishSources,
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

  // OFFICIAL MODE <-> SFU MICROPHONE SYNC (best-effort).
  //
  // The mode no longer RESTRICTS who may publish audio: a show is concurrent, and a lobby is an
  // open call, so every joined participant holds a microphone permission. This sync therefore
  // RESTORES microphone publishing for everyone (the repair step after an earlier narrowing, e.g.
  // an old "Mute all" that used `UpdateParticipant`). Muting is a deliberate moderator action
  // (`muteAllGuests`), never a side effect of the mode.
  //
  // Never throws: the mode is already authoritative in the database and every client enforces it
  // locally, so an unreachable SFU must not fail the toggle.
  async function syncOfficialMode({ groupId } = {}) {
    if (typeof updateParticipantPermissions !== "function" || typeof listParticipants !== "function") {
      return { synced: 0, skipped: true };
    }
    const room = roomNameFor(groupId);
    let listed;
    try {
      listed = await listParticipants({ room });
    } catch {
      return { synced: 0, skipped: true };
    }
    if (!listed?.ok) return { synced: 0, skipped: true };

    const sources = publishSourcesFor({ officialMode: false, canSpeak: true });
    const results = await Promise.all(
      (listed.participants || []).map(async (participant) => {
        const identity = String(participant?.identity || "");
        if (!identity) return false;
        try {
          const result = await updateParticipantPermissions({ room, identity, sources });
          return Boolean(result?.ok);
        } catch {
          // one participant must never abort the sync
          return false;
        }
      })
    );
    const synced = results.filter(Boolean).length;
    return { synced, room };
  }

  // ONE-TAP "MUTE ALL GUESTS" at the SFU. Guests are the participants whose join metadata did not
  // grant `canSpeak` (the host/moderators keep their microphone); the acting moderator is never
  // touched. Revoking the microphone permission disconnects any live audio immediately, and the
  // per-client `groupMuteAll` broadcast closes the UI switch for everyone else.
  async function muteAllGuests({ groupId, exceptIdentity = null } = {}) {
    if (typeof updateParticipantPermissions !== "function" || typeof listParticipants !== "function") {
      return { muted: 0, skipped: 0, unsupported: true };
    }
    const room = roomNameFor(groupId);
    let listed;
    try {
      listed = await listParticipants({ room });
    } catch {
      return { muted: 0, skipped: 0, failed: true };
    }
    if (!listed?.ok) return { muted: 0, skipped: 0, skippedReason: "sfu_unavailable" };

    const keep = exceptIdentity != null ? String(exceptIdentity) : "";
    const mutedSources = publishSourcesFor({ officialMode: true, canSpeak: false });
    let skipped = 0;
    const targets = [];
    for (const participant of listed.participants || []) {
      const identity = String(participant?.identity || "");
      if (!identity) continue;
      if (keep && identity === keep) {
        skipped += 1;
        continue;
      }
      let skipMute = false;
      if (participant?.metadata) {
        try {
          const meta = JSON.parse(participant.metadata) || {};
          // Moderators keep their microphone. Legacy tokens only carried `canSpeak`;
          // new tokens set `moderator` explicitly so a lobby guest (`canSpeak: true`)
          // is still muted by the host sweep.
          skipMute = meta.moderator === true || (meta.moderator !== false && meta.canSpeak === true);
        } catch {
          skipMute = false;
        }
      }
      if (skipMute) {
        skipped += 1;
        continue;
      }
      targets.push(identity);
    }
    // ONE sweep, fired in PARALLEL: a 50-guest room must not take 50 sequential round-trips.
    const results = await Promise.all(
      targets.map(async (identity) => {
        try {
          const result = await updateParticipantPermissions({
            room,
            identity,
            sources: mutedSources,
          });
          return Boolean(result?.ok);
        } catch {
          return false;
        }
      })
    );
    const muted = results.filter(Boolean).length;
    return { muted, skipped, room };
  }

  // RESTORE GUEST MICROPHONES at the SFU after a "Mute all guests" sweep.
  async function allowGuestMics({ groupId } = {}) {
    if (typeof updateParticipantPermissions !== "function" || typeof listParticipants !== "function") {
      return { restored: 0, unsupported: true };
    }
    const room = roomNameFor(groupId);
    let listed;
    try {
      listed = await listParticipants({ room });
    } catch {
      return { restored: 0, failed: true };
    }
    if (!listed?.ok) return { restored: 0, skippedReason: "sfu_unavailable" };

    const fullSources = publishSourcesFor({ officialMode: false, canSpeak: true });
    const targets = (listed.participants || [])
      .map((participant) => String(participant?.identity || ""))
      .filter(Boolean);
    const results = await Promise.all(
      targets.map(async (identity) => {
        try {
          const result = await updateParticipantPermissions({
            room,
            identity,
            sources: fullSources,
          });
          return Boolean(result?.ok);
        } catch {
          return false;
        }
      })
    );
    const restored = results.filter(Boolean).length;
    return { restored, room };
  }

  return {
    getMeeting,
    issueMeetingToken,
    endMeeting,
    revokeParticipant,
    // Official dialogue <-> open call: enforce the mode at the SFU.
    syncOfficialMode,
    // Moderator: revoke every guest microphone in one sweep, or restore them.
    muteAllGuests,
    allowGuestMics,
    // Exposed for callers/tests that need the gate on its own.
    assertMeetingGroup,
  };
};
