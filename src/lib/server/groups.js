// Moderated multilingual group service.
//
// Server-authoritative and dependency-injected (getDB/translateText/getIO/now)
// so the whole lifecycle is unit-testable offline. All mutations use atomic,
// guarded findOneAndUpdate; clients never supply roles, receiver lists, or
// language lists that are trusted.
import { ObjectId } from "mongodb";
import { ApiError } from "./http.js";
import { queueEnabled, requestTranslation } from "../queue/executor.js";
import { getRealtimeBus } from "../realtime/bus.js";
import { validateImageBuffer, MESSAGE_IMAGE_MAX_BYTES, ALLOWED_IMAGE_LABEL } from "./image.js";
import { IMAGE_MAX_MB } from "../shared/limits.js";
import {
  isSystemAdmin,
  privilegeRank,
  canActAsGroupAdmin,
} from "./roles.js";
import {
  isCanonicalDefaultName,
  resolveDefaultGroup,
  resolveDefaultGroupId,
} from "./defaultGroup.js";
import {
  notDowngradeFromFinalFilter,
  translationCommitFilter,
  translationFailureFilter,
} from "./translationGuard.js";

export const FLOOR = { IDLE: "idle", GRANTED: "granted", RECORDING: "recording", ENDED: "ended" };
export const TURN_STATE = { RECORDING: "recording", FINALIZING: "finalizing", FINAL: "final", FAILED: "failed" };
export const MEMBER_ROLE = { MEMBER: "member", GROUP_ADMIN: "groupAdmin" };
export const REQUEST_STATE = { PENDING: "pending", APPROVED: "approved", REJECTED: "rejected" };
// A group message is a turn: `voice` is an ordinary speaking turn, `text`/`image` are the
// two typed kinds a floor holder may post. Documents written before this field existed
// carry no `kind` and are therefore voice.
export const GROUP_MESSAGE_KIND = { VOICE: "voice", TEXT: "text", IMAGE: "image" };

// Speaking lease / heartbeat bounds.
export const GROUP_START_DEADLINE_MS = 20000; // granted-but-not-started auto-release
export const GROUP_HEARTBEAT_MS = 15000; // explicit recording heartbeat interval
// Per-turn duration cap (moderation bound). `0` disables the cap. A recording turn
// that passes its deadline is auto-finalized and released by the next touching
// request — the app has no background scheduler, so expiry is LAZY.
export const TURN_LIMIT_MIN_MS = 15000; // 15 s
export const TURN_LIMIT_MAX_MS = 1800000; // 30 min
export const TURN_LIMIT_OFF = 0;

const MAX_NAME = 80;
const MAX_DESC = 500;
const MAX_RULES = 4000;
const MAX_TRANSCRIPT = 4000;
// A typed group message is bounded exactly like a voice transcript: both end up in the
// same `transcript.originalText` slot, so one cap keeps the contract single-valued.
const MAX_MESSAGE_TEXT = 4000;
// Content-bearing fields a soft delete clears. The transcript carries BOTH the spoken
// transcript and a typed message (they are the same slot by design), so clearing it
// removes the words from every render path; the image is cleared for the same reason.
const SOFT_DELETED_TURN_FIELDS = ["transcript", "translations", "imageMessage"];
const oid = (v) => new ObjectId(String(v));

// Turn ids are stored as NUMBERS (the per-group monotonic counter in `counters`), but they
// arrive from a URL PATH (`/groups/[id]/turns/[turnId]`) as STRINGS, and MongoDB compares
// types strictly. An unnormalized id therefore matches NOTHING, which surfaces as:
// heartbeat -> 403 ("This speaking turn is no longer active."), snapshot/finalize -> 404,
// end/transfer -> 409, and interrupt -> a SILENT no-op (the floor is never released).
// Normalize every EXTERNALLY supplied turn id at the entry of the function that queries by
// it. Non-numeric ids (a caller-supplied legacy id) pass through untouched.
const toTurnId = (value) => {
  if (typeof value === "number") return value;
  if (typeof value !== "string") return value;
  const text = value.trim();
  if (!text) return value;
  const num = Number(text);
  return Number.isFinite(num) ? num : value;
};

// `isDefaultGroup` is SUPPLIED by the caller (resolved once per request against the
// database) rather than inferred from a field on the document: the UI must never advertise
// a meeting for a group the meeting service would reject. `meetingEnabled` is the
// UI-facing alias the client checks before rendering any meeting control.
export const publicGroup = (
  group,
  { membership = null, joinRequest = null, isDefaultGroup = false } = {}
) => ({
  _id: String(group._id),
  name: group.name,
  description: group.description || "",
  rules: group.rules || "",
  imageUrl: group.imageUrl || null,
  memberCount: group.memberCount || 0,
  turnLimitMs: Number(group.turnLimitMs) || 0,
  isDefault: Boolean(isDefaultGroup),
  meetingEnabled: Boolean(isDefaultGroup),
  membership: membership && membership.status === "active" ? membership.role : null,
  joinRequestStatus: joinRequest ? joinRequest.status : null,
  createdAt: group.createdAt,
  updatedAt: group.updatedAt,
});

export const publicMember = (user, membership) => ({
  userId: String(user._id),
  displayName: user.displayName || "Member",
  photoURL: user.photoURL || null,
  language: user.language || null,
  role: membership?.role || MEMBER_ROLE.MEMBER,
});

export const publicTurn = (turn) => ({
  _id: String(turn._id),
  groupId: String(turn.groupId),
  turnId: turn.turnId,
  // `voice` unless a typed message was posted. The client renders the three kinds
  // differently but keeps ONE timeline.
  kind: turn.kind || GROUP_MESSAGE_KIND.VOICE,
  speakerId: String(turn.speakerId),
  speakerLanguage: turn.speakerLanguage || null,
  state: turn.state,
  transcript: turn.transcript ?? null,
  imageMessage: turn.imageMessage ?? null,
  translations: turn.translations || {},
  // Soft delete + edit markers. A deleted turn is TERMINAL on the client too: only the
  // identity survives (content fields are cleared here and in the database).
  isDeleted: turn.isDeleted === true,
  deletedAt: turn.deletedAt || null,
  editedAt: turn.editedAt || null,
  startedAt: turn.startedAt || null,
  turnDeadlineAt: turn.turnDeadlineAt || null,
  finalizeReason: turn.finalizeReason || null,
  createdAt: turn.createdAt,
  updatedAt: turn.updatedAt,
});

// The ONLY mutation a group-message delete performs: flag it, stamp it, clear the
// content. Mirrors the DM soft delete (`lib/server/messages.js`) so both sides of the
// product describe a deleted message the same way.
export const buildTurnSoftDeleteUpdate = ({ now = () => new Date() } = {}) => {
  const ts = now();
  return {
    $set: { isDeleted: true, deletedAt: ts, updatedAt: ts },
    $unset: Object.fromEntries(SOFT_DELETED_TURN_FIELDS.map((field) => [field, ""])),
  };
};

// Who may delete: the message's author, or a moderator (group admin / system admin).
// Compared as strings so ObjectId/string storage both work.
export const canDeleteTurn = ({ turn, actorId, canModerate }) =>
  Boolean(turn) && (String(turn.speakerId) === String(actorId) || Boolean(canModerate));


export const publicFloor = (floor) =>
  floor
    ? {
        turnId: floor.turnId ?? null,
        speakerId: floor.speakerId ? String(floor.speakerId) : null,
        state: floor.state || FLOOR.IDLE,
        grantedBy: floor.grantedBy ? String(floor.grantedBy) : null,
        grantedAt: floor.grantedAt || null,
        sessionId: floor.sessionId || null,
        grantDeadlineAt: floor.grantDeadlineAt || null,
        leaseExpiresAt: floor.leaseExpiresAt || null,
        turnDeadlineAt: floor.turnDeadlineAt || null,
      }
    : { turnId: null, speakerId: null, state: FLOOR.IDLE, grantedBy: null, grantedAt: null, sessionId: null, grantDeadlineAt: null, leaseExpiresAt: null, turnDeadlineAt: null };

export const createGroupService = ({
  getDB,
  translateText,
  getIO,
  runTranslation,
  // Message-image storage, injected exactly like the DB/translator/socket so the whole
  // message lifecycle stays unit-testable without Cloudinary. Wired in groupsFactory.js.
  uploadImage = null,
  destroyImage = null,
  // Best-effort SFU eviction when a member is removed or leaves (meetingFactory).
  revokeMeetingParticipant = null,
  now = () => new Date(),
}) => {
  const col = async (name) => (await getDB()).collection(name);
  const emit = (room, event, payload) => getIO?.()?.to(room)?.emit(event, payload);
  // Translation ALWAYS goes through the shared execution path (never a bare
  // translateText when a shared path is configured).
  const translate = runTranslation || translateText;

  const loadActor = async (firebaseUid) => {
    const users = await col("users");
    const user = await users.findOne({ firebaseUid });
    if (!user) throw new ApiError(404, "User not found.");
    return user;
  };

  const requireSystemAdmin = (actor) => {
    if (!isSystemAdmin(actor)) throw new ApiError(403, "System administrator only.");
  };

  // ---- centralized ID normalization + authoritative membership lookup ----
  // Every membership lookup MUST normalize both ids: a STRING groupId (as it
  // arrives from the URL) never matches an ObjectId field in real MongoDB. That
  // mismatch is why a member saw "you are not a member of this group" on Raise
  // hand while the group header (which looked up by the ObjectId `group._id`)
  // correctly said they were a member.
  const toObjectId = (value) => (value instanceof ObjectId ? value : oid(value));

  const getMembership = async (groupId, userId) => {
    const members = await col("group_members");
    return members.findOne({
      groupId: toObjectId(groupId),
      userId: toObjectId(userId),
      status: "active",
    });
  };

  const requireMembership = async (groupId, actor) => {
    const membership = await getMembership(groupId, actor._id);
    if (!membership) throw new ApiError(403, "You are not a member of this group.");
    return membership;
  };

  const requireGroupAdmin = async (groupId, actor) => {
    const membership = await getMembership(groupId, actor._id);
    const rank = privilegeRank({ user: actor, membership });
    if (!canActAsGroupAdmin({ actorRank: rank })) {
      throw new ApiError(403, "Group administrator only.");
    }
    return membership;
  };

  // Read/management access: an ACTIVE member OR a system admin. A system admin may
  // VIEW/MANAGE every group WITHOUT joining. This NEVER grants membership, speaking
  // permission, or an open microphone (those still require active membership), and
  // ordinary nonmembers remain blocked.
  const requireGroupAccess = async (groupId, actor) => {
    const membership = await getMembership(groupId, actor._id);
    if (membership) return membership;
    if (isSystemAdmin(actor)) return null;
    throw new ApiError(403, "You are not a member of this group.");
  };

  // PARTICIPATION policy — used by hands, speaking eligibility, recording,
  // updates, heartbeat and finalization: an ACTIVE member OR an authoritative
  // system admin (`users.role === "admin"`) may participate. An admin participates
  // WITHOUT a membership document, but this grants NO membership, NO speaking
  // permission and NO microphone — the single speaking floor and the explicit
  // "start" action still apply. Membership-ONLY actions (e.g. Leave) keep using
  // requireMembership().
  const requireParticipation = async (groupId, actor) => {
    const membership = await getMembership(groupId, actor._id);
    if (membership) return membership;
    if (isSystemAdmin(actor)) return null;
    throw new ApiError(403, "You are not a member of this group.");
  };

  // Same policy for a TARGET user id (floor grant/transfer): an active member OR a
  // system admin may hold the floor.
  const isParticipant = async (groupId, userId) => {
    if (await getMembership(groupId, userId)) return true;
    const user = await (await col("users")).findOne({ _id: toObjectId(userId) });
    return isSystemAdmin(user);
  };

  // THE FLOOR IS THE POSTING PERMISSION. Posting a message into the room (typed text or
  // an image) requires the CURRENT floor - granted or actively recording - exactly like
  // speaking does, so one member's words never collide with another's turn. Read from the
  // DATABASE, never from the request, and re-checked on EVERY write.
  const requireFloorHolder = async (groupId, actor) => {
    const gid = toObjectId(groupId);
    const floor = (await (await col("groups")).findOne({ _id: gid }))?.floor;
    const holds =
      floor &&
      String(floor.speakerId ?? "") === String(actor._id) &&
      (floor.state === FLOOR.GRANTED || floor.state === FLOOR.RECORDING);
    if (!holds) {
      throw new ApiError(403, "You need the floor before you can post in this group.");
    }
    return floor;
  };

  // ---- groups ----
  async function createGroup({ actor, name, description, rules, imageUrl }) {
    requireSystemAdmin(actor);
    const cleanName = String(name || "").trim();
    const cleanRules = String(rules || "").trim();
    const cleanDesc = String(description || "").trim();
    if (!cleanName || cleanName.length > MAX_NAME) throw new ApiError(400, "Group name is required (max 80 chars).");
    if (!cleanRules || cleanRules.length > MAX_RULES) throw new ApiError(400, "Group rules are required.");
    if (cleanDesc.length > MAX_DESC) throw new ApiError(400, "Description is too long.");

    const groups = await col("groups");
    const members = await col("group_members");
    const ts = now();
    // A group becomes the DEFAULT (meeting-enabled) group only when NO default exists yet
    // and its name is canonical - first-wins, so a duplicate can never take the meetings
    // over. A unique partial index on `isDefault` enforces the same rule in the database.
    const existingDefault = await resolveDefaultGroup(await getDB());
    const isDefaultGroup = !existingDefault && isCanonicalDefaultName(cleanName);
    const doc = {
      name: cleanName,
      description: cleanDesc,
      rules: cleanRules,
      imageUrl: imageUrl || null,
      createdBy: actor._id,
      memberCount: 1,
      turnLimitMs: TURN_LIMIT_OFF,
      isDefault: isDefaultGroup,
      floor: { turnId: null, speakerId: null, state: FLOOR.IDLE, grantedBy: null, grantedAt: null, sessionId: null },
      createdAt: ts,
      updatedAt: ts,
    };
    const res = await groups.insertOne(doc);
    await members.insertOne({
      groupId: res.insertedId,
      userId: actor._id,
      role: MEMBER_ROLE.GROUP_ADMIN,
      status: "active",
      joinedAt: ts,
      addedBy: actor._id,
    });
    return publicGroup(
      { ...doc, _id: res.insertedId },
      { membership: { status: "active", role: MEMBER_ROLE.GROUP_ADMIN }, isDefaultGroup }
    );
  }

  async function updateGroup({ actor, groupId, patch = {} }) {
    requireSystemAdmin(actor);
    const groups = await col("groups");
    // `isDefault` is NEVER writable through the API: the meeting group is chosen by the
    // canonical resolver (and the unique partial index), not by a PATCH body.
    const set = { updatedAt: now() };
    if (typeof patch.name === "string" && patch.name.trim()) set.name = patch.name.trim().slice(0, MAX_NAME);
    if (typeof patch.description === "string") set.description = patch.description.trim().slice(0, MAX_DESC);
    if (typeof patch.rules === "string" && patch.rules.trim()) set.rules = patch.rules.trim().slice(0, MAX_RULES);
    if (typeof patch.imageUrl === "string") set.imageUrl = patch.imageUrl;
    const updated = await groups.findOneAndUpdate({ _id: oid(groupId) }, { $set: set }, { returnDocument: "after" });
    if (!updated) throw new ApiError(404, "Group not found.");
    const defaultGroupId = await resolveDefaultGroupId(await getDB());
    return publicGroup(updated, {
      isDefaultGroup: Boolean(defaultGroupId) && String(updated._id) === defaultGroupId,
    });
  }

  async function listDiscoverable({ actor }) {
    const groups = await col("groups");
    const members = await col("group_members");
    const requests = await col("group_join_requests");
    const all = await groups.find({}).sort({ createdAt: 1 }).toArray();
    // Resolve the default ONCE per list, so the cards and the meeting service always agree.
    const defaultGroupId = await resolveDefaultGroupId(await getDB());
    const result = [];
    for (const group of all) {
      const membership = await members.findOne({ groupId: group._id, userId: actor._id, status: "active" });
      const joinRequest = await requests.findOne({ groupId: group._id, userId: actor._id });
      result.push(
        publicGroup(group, {
          membership,
          joinRequest,
          isDefaultGroup: Boolean(defaultGroupId) && String(group._id) === defaultGroupId,
        })
      );
    }
    return result;
  }

  async function getGroup({ actor, groupId }) {
    // Opening/refreshing the room heals an over-time turn (lazy expiry), so the
    // moderator and every reader see the released floor immediately.
    await enforceTurnDeadline(groupId);
    const groups = await col("groups");
    const group = await groups.findOne({ _id: oid(groupId) });
    if (!group) throw new ApiError(404, "Group not found.");
    const membership = await getMembership(group._id, actor._id);
    if (!membership && !isSystemAdmin(actor)) throw new ApiError(403, "You are not a member of this group.");
    const members = await col("group_members");
    const users = await col("users");
    const memberDocs = await members.find({ groupId: group._id, status: "active" }).toArray();
    const roster = [];
    for (const m of memberDocs) {
      const user = await users.findOne({ _id: m.userId });
      if (user) roster.push(publicMember(user, m));
    }
    const hands = await col("group_hands");
    const handDocs = await hands.find({ groupId: group._id }).sort({ seq: 1 }).toArray();
    const queue = [];
    for (const h of handDocs) {
      const user = await users.findOne({ _id: h.userId });
      if (user) queue.push(publicMember(user, { role: MEMBER_ROLE.MEMBER }));
    }
    // The default group is resolved ONCE for this request; the client uses `meetingEnabled`
    // to decide whether to render ANY meeting control.
    const defaultGroupId = await resolveDefaultGroupId(await getDB());
    return {
      group: publicGroup(group, {
        membership,
        isDefaultGroup: Boolean(defaultGroupId) && String(group._id) === defaultGroupId,
      }),
      members: roster,
      hands: queue,
      floor: publicFloor(group.floor),
    };
  }


  // ---- membership helpers ----
  const refreshMemberCount = async (groupId) => {
    const members = await col("group_members");
    const n = await members.countDocuments({ groupId, status: "active" });
    const groups = await col("groups");
    await groups.findOneAndUpdate({ _id: groupId }, { $set: { memberCount: n } }, { returnDocument: "after" });
    return n;
  };

  const revokeSocketAccess = (groupId, userId) => {
    const io = getIO?.();
    // Active connections stop receiving group events immediately (works across
    // instances with the Redis adapter, per-instance otherwise).
    io?.in(`user:${userId}`)?.socketsLeave(`group:${groupId}`);
    // Vercel/raw-WebSocket path: tell EVERY instance to drop the user from the
    // group room too (Redis bus when configured; in-process otherwise).
    const bus = getRealtimeBus?.();
    if (bus?.publishRevoke) void bus.publishRevoke(String(userId), `group:${groupId}`);
  };

  const releaseFloorIfSpeaker = async (groupId, userId, reason) => {
    const groups = await col("groups");
    const hands = await col("group_hands");
    const before = await groups.findOne({ _id: groupId });
    const activeTurnId = before?.floor?.turnId ?? null;
    const released = await groups.findOneAndUpdate(
      {
        _id: groupId,
        "floor.speakerId": userId,
        "floor.state": { $in: [FLOOR.GRANTED, FLOOR.RECORDING] },
      },
      {
        $set: {
          floor: { turnId: null, speakerId: null, state: FLOOR.ENDED, grantedBy: null, grantedAt: null, sessionId: null, grantDeadlineAt: null, leaseExpiresAt: null },
          updatedAt: now(),
        },
      },
      { returnDocument: "after" }
    );
    // A speaking turn ending always lowers that member's hand.
    await hands.deleteOne({ groupId, userId });
    if (released) {
      // Safely finalize ALREADY-ACCEPTED content of the abandoned turn.
      if (activeTurnId != null) {
        await finalizeTurnInternal({ groupId, turnId: activeTurnId, reason });
      }
      emit(`group:${groupId}`, "groupFloor", {
        groupId: String(groupId),
        floor: publicFloor(released.floor),
        reason,
      });
      emit(`group:${groupId}`, "groupHands", { groupId: String(groupId) });
    }
    return Boolean(released);
  };

  // Configured per-turn cap in ms (0 = disabled), clamped to the moderation bounds.
  const turnLimitOf = (group) => {
    const value = Number(group?.turnLimitMs);
    if (!Number.isFinite(value) || value <= 0) return TURN_LIMIT_OFF;
    return Math.max(TURN_LIMIT_MIN_MS, Math.min(value, TURN_LIMIT_MAX_MS));
  };

  // LAZY expiry of the per-turn duration cap. The app has no background scheduler,
  // so ANY touching request (transcript snapshot, heartbeat, finalize, raise hand,
  // floor grant, opening the room, an explicit sweep) releases an over-time turn:
  // its already-accepted content is finalized with reason "time_limit", the floor is
  // cleared, the speaker's hand is lowered and `groupFloor` is emitted — which is
  // exactly the event that makes the speaker's client stop its microphone.
  // Returns true only for the call that performed the release (idempotent).
  const enforceTurnDeadline = async (groupId, atMs) => {
    const gid = toObjectId(groupId);
    const at = atMs ?? now().getTime();
    const floor = (await (await col("groups")).findOne({ _id: gid }))?.floor;
    if (!floor || floor.state !== FLOOR.RECORDING || floor.turnId == null) return false;
    const deadline = floor.turnDeadlineAt ? new Date(floor.turnDeadlineAt).getTime() : null;
    if (deadline == null || deadline > at) return false;
    return releaseFloorIfSpeaker(gid, floor.speakerId, "time_limit");
  };

  // ---- join requests ----
  async function requestJoin({ actor, groupId }) {
    const groups = await col("groups");
    const group = await groups.findOne({ _id: oid(groupId) });
    if (!group) throw new ApiError(404, "Group not found.");
    const existingMembership = await getMembership(group._id, actor._id);
    if (existingMembership) return { state: "member" };

    const requests = await col("group_join_requests");
    const ts = now();
    // Deterministic identity (groupId + userId) => concurrent/duplicate requests
    // converge on ONE record (idempotent). A rejected request may be re-requested.
    const request = await requests.findOneAndUpdate(
      { groupId: group._id, userId: actor._id },
      {
        $set: { status: REQUEST_STATE.PENDING, updatedAt: ts },
        $setOnInsert: { groupId: group._id, userId: actor._id, createdAt: ts, decidedAt: null, decidedBy: null },
      },
      { upsert: true, returnDocument: "after" }
    );
    emit(`group:${groupId}`, "groupJoinRequest", { groupId: String(groupId), userId: String(actor._id) });
    return { state: request.status };
  }

  async function listJoinRequests({ actor, groupId }) {
    requireSystemAdmin(actor);
    const requests = await col("group_join_requests");
    const users = await col("users");
    const pending = await requests.find({ groupId: oid(groupId), status: REQUEST_STATE.PENDING }).toArray();
    const out = [];
    for (const r of pending) {
      const user = await users.findOne({ _id: r.userId });
      if (user) out.push({ _id: String(r._id), userId: String(r.userId), displayName: user.displayName || "Member", photoURL: user.photoURL || null, language: user.language || null, createdAt: r.createdAt });
    }
    return out;
  }

  async function decideJoinRequest({ actor, groupId, requestId, approve }) {
    requireSystemAdmin(actor);
    const gid = oid(groupId);
    const requests = await col("group_join_requests");
    const ts = now();
    const decided = await requests.findOneAndUpdate(
      { _id: oid(requestId), groupId: gid, status: REQUEST_STATE.PENDING },
      { $set: { status: approve ? REQUEST_STATE.APPROVED : REQUEST_STATE.REJECTED, decidedAt: ts, decidedBy: actor._id } },
      { returnDocument: "after" }
    );
    if (!decided) {
      const existing = await requests.findOne({ _id: oid(requestId), groupId: gid });
      if (!existing) throw new ApiError(404, "Join request not found.");
      return { state: existing.status, idempotent: true };
    }
    if (approve) {
      const members = await col("group_members");
      const userMembership = await members.findOne({ groupId: gid, userId: decided.userId });
      if (!userMembership) {
        await members.insertOne({
          groupId: gid,
          userId: decided.userId,
          role: MEMBER_ROLE.MEMBER,
          status: "active",
          joinedAt: ts,
          addedBy: actor._id,
        });
      } else {
        await members.findOneAndUpdate(
          { _id: userMembership._id },
          { $set: { status: "active", joinedAt: ts, addedBy: actor._id } },
          { returnDocument: "after" }
        );
      }
      await refreshMemberCount(gid);
      emit(`group:${groupId}`, "groupMembership", { groupId: String(groupId), userId: String(decided.userId), membership: "member" });
    }
    return { state: decided.status, idempotent: false };
  }


  // ---- group-admin assignment + removal + leave ----
  async function assignGroupAdmin({ actor, groupId, userId, on }) {
    requireSystemAdmin(actor);
    const gid = oid(groupId);
    const members = await col("group_members");
    const membership = await members.findOne({ groupId: gid, userId: oid(userId), status: "active" });
    if (!membership) throw new ApiError(404, "Member not found.");
    const updated = await members.findOneAndUpdate(
      { _id: membership._id },
      { $set: { role: on ? MEMBER_ROLE.GROUP_ADMIN : MEMBER_ROLE.MEMBER, updatedAt: now() } },
      { returnDocument: "after" }
    );
    emit(`group:${groupId}`, "groupMembership", { groupId: String(groupId), userId: String(userId), membership: updated.role });
    return { role: updated.role };
  }

  async function removeMember({ actor, groupId, userId }) {
    const gid = oid(groupId);
    const actorMembership = await requireGroupAdmin(groupId, actor);
    const targetId = oid(userId);
    if (String(actor._id) === String(targetId)) throw new ApiError(400, "Use leave to exit the group.");

    const users = await col("users");
    const targetUser = await users.findOne({ _id: targetId });
    if (!targetUser) throw new ApiError(404, "Member not found.");
    const members = await col("group_members");
    const targetMembership = await members.findOne({ groupId: gid, userId: targetId, status: "active" });
    if (!targetMembership) throw new ApiError(404, "Member not found.");

    // Privilege boundary: never act on equal-or-higher privilege (e.g. a system
    // admin can never be removed here).
    const actorRank = privilegeRank({ user: actor, membership: actorMembership });
    const targetRank = privilegeRank({ user: targetUser, membership: targetMembership });
    if (!(actorRank > targetRank)) throw new ApiError(403, "You cannot remove a higher-privileged administrator.");

    await members.deleteOne({ _id: targetMembership._id });
    const hands = await col("group_hands");
    await hands.deleteOne({ groupId: gid, userId: targetId });
    await releaseFloorIfSpeaker(gid, targetId, "removed");
    await refreshMemberCount(gid);
    revokeSocketAccess(String(groupId), String(targetId));
    // Media plane: drop the removed member from the SFU room too. Best-effort - the group
    // removal has already succeeded and must not be undone by an unreachable SFU.
    if (typeof revokeMeetingParticipant === "function") {
      void revokeMeetingParticipant({ groupId: String(groupId), userId: String(targetId) }).catch(() => {});
    }
    emit(`group:${groupId}`, "groupMembership", { groupId: String(groupId), userId: String(targetId), membership: null });
    return { removed: String(targetId) };
  }

  async function leaveGroup({ actor, groupId }) {
    const gid = oid(groupId);
    const membership = await requireMembership(groupId, actor);
    const members = await col("group_members");
    await members.deleteOne({ _id: membership._id });
    const hands = await col("group_hands");
    await hands.deleteOne({ groupId: gid, userId: actor._id });
    await releaseFloorIfSpeaker(gid, actor._id, "left");
    await refreshMemberCount(gid);
    revokeSocketAccess(String(groupId), String(actor._id));
    // Media plane: a member who leaves must not keep a live media session.
    if (typeof revokeMeetingParticipant === "function") {
      void revokeMeetingParticipant({ groupId: String(groupId), userId: String(actor._id) }).catch(() => {});
    }
    emit(`group:${groupId}`, "groupMembership", { groupId: String(groupId), userId: String(actor._id), membership: null });
    return { left: true };
  }

  async function listMembers({ actor, groupId }) {
    await requireGroupAccess(groupId, actor);
    const { members } = await getGroup({ actor, groupId });
    return members;
  }


  // ---- raise / lower hand ----
  async function raiseHand({ actor, groupId }) {
    const gid = oid(groupId);
    await requireParticipation(groupId, actor);
    // Heal the room on any activity: an over-time speaker is released before the
    // queue is read, so a member is never queued behind a stalled turn.
    await enforceTurnDeadline(groupId);
    const group = await (await col("groups")).findOne({ _id: gid });
    if (group?.floor?.speakerId && String(group.floor.speakerId) === String(actor._id)) {
      return { raised: false, reason: "already_speaking" };
    }
    const counters = await col("counters");
    const seqDoc = await counters.findOneAndUpdate(
      { _id: `group:${groupId}:hand` },
      { $setOnInsert: { _id: `group:${groupId}:hand` }, $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" }
    );
    const hands = await col("group_hands");
    const ts = now();
    // Idempotent: one hand per (groupId,userId); re-raising keeps the position.
    await hands.findOneAndUpdate(
      { groupId: gid, userId: actor._id },
      { $setOnInsert: { groupId: gid, userId: actor._id, seq: seqDoc.seq, at: ts }, $set: { updatedAt: ts } },
      { upsert: true, returnDocument: "after" }
    );
    emit(`group:${groupId}`, "groupHands", { groupId: String(groupId) });
    return { raised: true };
  }

  async function lowerHand({ actor, groupId }) {
    const gid = oid(groupId);
    await requireParticipation(groupId, actor);
    await (await col("group_hands")).deleteOne({ groupId: gid, userId: actor._id });
    emit(`group:${groupId}`, "groupHands", { groupId: String(groupId) });
    return { lowered: true };
  }

  async function listHands({ actor, groupId }) {
    await requireParticipation(groupId, actor);
    const { hands } = await getGroup({ actor, groupId });
    return hands;
  }

  // ---- admin hand-queue overrides (group admins + system admins) ----
  // A moderator can drop a queued member WITHOUT seating them. The current speaker
  // has no hand row (grantFloor consumes it), and that case is rejected explicitly
  // so the moderator is pointed at "End turn" instead of a silent no-op.
  async function lowerHandOf({ actor, groupId, userId }) {
    await requireGroupAdmin(groupId, actor);
    if (!ObjectId.isValid(String(userId))) throw new ApiError(400, "Invalid member id.");
    const gid = oid(groupId);
    const targetId = oid(userId);
    const floor = (await (await col("groups")).findOne({ _id: gid }))?.floor;
    if (floor?.speakerId && String(floor.speakerId) === String(targetId)) {
      throw new ApiError(400, "That member holds the floor. End their turn instead.");
    }
    const res = await (await col("group_hands")).deleteOne({ groupId: gid, userId: targetId });
    const removed = (res?.deletedCount ?? 0) > 0;
    if (removed) emit(`group:${groupId}`, "groupHands", { groupId: String(groupId) });
    return { removed, userId: String(targetId) };
  }

  // Clear the whole speaker queue (never the floor itself).
  async function clearHands({ actor, groupId }) {
    await requireGroupAdmin(groupId, actor);
    const gid = oid(groupId);
    const res = await (await col("group_hands")).deleteMany({ groupId: gid });
    const removed = Number(res?.deletedCount) || 0;
    if (removed > 0) emit(`group:${groupId}`, "groupHands", { groupId: String(groupId) });
    return { removed };
  }

  // Per-turn duration cap. Group admins own it (it governs the floor, like
  // grant/end/transfer); 0 turns the cap off. Always clamped to the bounds so a
  // moderator cannot configure a cap shorter than a single heartbeat interval.
  //
  // A NEW cap applies to the NEXT turn (nobody is cut off mid-sentence), but turning
  // the cap OFF also clears a RUNNING deadline — "remove the limit" must unblock the
  // current speaker immediately.
  async function setTurnLimit({ actor, groupId, turnLimitMs }) {
    await requireGroupAdmin(groupId, actor);
    const raw = Number(turnLimitMs);
    if (!Number.isFinite(raw) || raw < 0) throw new ApiError(400, "A valid turn time limit is required.");
    const value = raw <= 0 ? TURN_LIMIT_OFF : Math.max(TURN_LIMIT_MIN_MS, Math.min(raw, TURN_LIMIT_MAX_MS));
    const gid = oid(groupId);
    const ts = now();
    const groups = await col("groups");
    const updated = await groups.findOneAndUpdate(
      { _id: gid },
      {
        $set: {
          turnLimitMs: value,
          updatedAt: ts,
          ...(value === TURN_LIMIT_OFF ? { "floor.turnDeadlineAt": null } : {}),
        },
      },
      { returnDocument: "after" }
    );
    if (!updated) throw new ApiError(404, "Group not found.");
    if (value === TURN_LIMIT_OFF) {
      await (await col("group_turns")).findOneAndUpdate(
        { groupId: gid, state: TURN_STATE.RECORDING },
        { $set: { turnDeadlineAt: null, updatedAt: ts } },
        { returnDocument: "after" }
      );
    }
    emit(`group:${groupId}`, "groupFloor", {
      groupId: String(groupId),
      floor: publicFloor(updated.floor),
      turnLimitMs: value,
      reason: "turn_limit",
    });
    return { turnLimitMs: value };
  }

  // ---- floor (server-authoritative, monotonic turn ids) ----
  const nextTurnId = async (groupId) => {
    const counters = await col("counters");
    const doc = await counters.findOneAndUpdate(
      { _id: `group:${groupId}:turn` },
      { $setOnInsert: { _id: `group:${groupId}:turn` }, $inc: { seq: 1 } },
      { upsert: true, returnDocument: "after" }
    );
    return doc.seq;
  };

  async function finalizeTurnInternal({ groupId, turnId, reason }) {
    // Internal callers pass the stored (numeric) id, but this also runs from externally
    // supplied ids (end/transfer/interrupt), so it normalizes the same way.
    turnId = toTurnId(turnId);
    const turns = await col("group_turns");
    const finalized = await turns.findOneAndUpdate(
      { groupId: oid(groupId), turnId, state: TURN_STATE.RECORDING, isDeleted: { $ne: true } },
      { $set: { state: TURN_STATE.FINAL, finalizedAt: now(), updatedAt: now(), finalizeReason: reason || "ended" } },
      { returnDocument: "after" }
    );
    if (!finalized) return null;
    // Finalize only ALREADY-ACCEPTED content (no fresh content is accepted here).
    const rev = finalized.transcript?.transcriptRevision ?? finalized.transcript?.revision ?? 0;
    const originalText = finalized.transcript?.originalText;
    if (originalText) {
      // Same fallback chain as the speaker-driven finalize: a turn without a stored language is
      // still translated instead of being dropped.
      const sourceLanguage = await resolveSourceLanguage({ turn: finalized });
      await scheduleTranslations({
        groupId,
        turnId,
        revision: rev,
        text: originalText,
        sourceLanguage,
        mode: "final",
      });
    }
    emit(`group:${groupId}`, "groupTurn", publicTurn(finalized));
    return publicTurn(finalized);
  }

  async function grantFloor({ actor, groupId, userId }) {
    await requireGroupAdmin(groupId, actor);
    // An over-time speaker is released FIRST, otherwise "someone already has the
    // floor" would block the moderator from seating the next speaker.
    await enforceTurnDeadline(groupId);
    const gid = oid(groupId);
    const targetId = oid(userId);
    if (!(await isParticipant(gid, targetId))) throw new ApiError(404, "Participant not found.");
    const turnId = await nextTurnId(groupId);
    const ts = now();
    // Atomic: only one floor at a time. No other member's mic is activated —
    // the chosen member must explicitly start recording.
    const updated = await (await col("groups")).findOneAndUpdate(
      { _id: gid, "floor.state": { $in: [null, FLOOR.IDLE, FLOOR.ENDED] } },
      {
        $set: {
          floor: {
            turnId,
            speakerId: targetId,
            state: FLOOR.GRANTED,
            grantedBy: actor._id,
            grantedAt: ts,
            sessionId: null,
            grantDeadlineAt: new Date(ts.getTime() + GROUP_START_DEADLINE_MS),
            leaseExpiresAt: null,
          },
          updatedAt: ts,
        },
      },
      { returnDocument: "after" }
    );
    if (!updated) throw new ApiError(409, "Someone already has the floor.");
    // Race recheck: the member could be removed between the check and the grant.
    if (!(await isParticipant(gid, targetId))) {
      await releaseFloorIfSpeaker(gid, targetId, "removed");
      throw new ApiError(409, "That member is no longer in the group.");
    }
    await (await col("group_hands")).deleteOne({ groupId: gid, userId: targetId });
    emit(`group:${groupId}`, "groupFloor", { groupId: String(groupId), floor: publicFloor(updated.floor), reason: "granted" });
    emit(`group:${groupId}`, "groupHands", { groupId: String(groupId) });
    return publicFloor(updated.floor);
  }

  async function endTurn({ actor, groupId, turnId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireGroupAdmin(groupId, actor);
    const gid = oid(groupId);
    const current = await (await col("groups")).findOne({ _id: gid });
    const speakerId = current?.floor?.speakerId ?? null;
    const updated = await (await col("groups")).findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId, "floor.state": { $in: [FLOOR.GRANTED, FLOOR.RECORDING] } },
      {
        $set: {
          floor: { turnId: null, speakerId: null, state: FLOOR.ENDED, grantedBy: null, grantedAt: null, sessionId: null, grantDeadlineAt: null, leaseExpiresAt: null },
          updatedAt: now(),
        },
      },
      { returnDocument: "after" }
    );
    if (!updated) throw new ApiError(409, "That turn is no longer active.");
    if (speakerId) await (await col("group_hands")).deleteOne({ groupId: gid, userId: speakerId });
    await finalizeTurnInternal({ groupId, turnId, reason: "ended" });
    emit(`group:${groupId}`, "groupFloor", { groupId: String(groupId), floor: publicFloor(updated.floor), reason: "ended" });
    return publicFloor(updated.floor);
  }


  async function transferFloor({ actor, groupId, turnId, toUserId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireGroupAdmin(groupId, actor);
    const gid = oid(groupId);
    const targetId = oid(toUserId);
    if (!(await isParticipant(gid, targetId))) throw new ApiError(404, "Participant not found.");
    const current = await (await col("groups")).findOne({ _id: gid });
    const previousSpeaker = current?.floor?.speakerId ?? null;
    const newTurnId = await nextTurnId(groupId);
    const ts = now();
    const updated = await (await col("groups")).findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId, "floor.state": { $in: [FLOOR.GRANTED, FLOOR.RECORDING] } },
      {
        $set: {
          floor: {
            turnId: newTurnId,
            speakerId: targetId,
            state: FLOOR.GRANTED,
            grantedBy: actor._id,
            grantedAt: ts,
            sessionId: null,
            grantDeadlineAt: new Date(ts.getTime() + GROUP_START_DEADLINE_MS),
            leaseExpiresAt: null,
          },
          updatedAt: ts,
        },
      },
      { returnDocument: "after" }
    );
    if (!updated) throw new ApiError(409, "That turn is no longer active.");
    // Race recheck: the target could be removed mid-transfer.
    if (!(await isParticipant(gid, targetId))) {
      await releaseFloorIfSpeaker(gid, targetId, "removed");
      throw new ApiError(409, "That member is no longer in the group.");
    }
    const hands = await col("group_hands");
    if (previousSpeaker) await hands.deleteOne({ groupId: gid, userId: previousSpeaker });
    await hands.deleteOne({ groupId: gid, userId: targetId });
    // The previous turn's already-accepted content finalizes; late results from
    // it can no longer touch the new turn (guarded by turnId + state + session).
    await finalizeTurnInternal({ groupId, turnId, reason: "transferred" });
    emit(`group:${groupId}`, "groupFloor", {
      groupId: String(groupId),
      floor: publicFloor(updated.floor),
      previousTurnId: turnId,
      reason: "transferred",
    });
    return publicFloor(updated.floor);
  }

  // Bounded recovery: releases expired GRANTS (never started) and expired
  // recording LEASES. A live speaker that keeps heart-beating is never released,
  // even during silence.
  async function recoverStale({ groupId, nowMs } = {}) {
    const gid = oid(groupId);
    const at = nowMs ?? now().getTime();
    const groups = await col("groups");
    const hands = await col("group_hands");
    const turns = await col("group_turns");
    let released = 0;

    // 1. granted-but-not-started past the start deadline.
    const floor = (await groups.findOne({ _id: gid }))?.floor;
    if (floor && floor.state === FLOOR.GRANTED && floor.grantDeadlineAt && new Date(floor.grantDeadlineAt).getTime() < at) {
      if (await releaseFloorIfSpeaker(gid, floor.speakerId, "start_deadline")) released += 1;
    }

    // 2. recording turns whose explicit lease expired.
    const active = await turns.find({ groupId: gid, state: TURN_STATE.RECORDING }).toArray();
    for (const turn of active) {
      const lease = turn.leaseExpiresAt ? new Date(turn.leaseExpiresAt).getTime() : null;
      const expired = lease != null ? lease < at : false;
      if (!expired) continue;
      await groups.findOneAndUpdate(
        { _id: gid, "floor.turnId": turn.turnId, "floor.state": { $in: [FLOOR.GRANTED, FLOOR.RECORDING] } },
        {
          $set: {
            floor: { turnId: null, speakerId: null, state: FLOOR.ENDED, grantedBy: null, grantedAt: null, sessionId: null, grantDeadlineAt: null, leaseExpiresAt: null },
            updatedAt: now(),
          },
        },
        { returnDocument: "after" }
      );
      await hands.deleteOne({ groupId: gid, userId: turn.speakerId });
      await finalizeTurnInternal({ groupId, turnId: turn.turnId, reason: "lease_expired" });
      released += 1;
    }

    // 3. recording turns past their configured duration cap (the same lazy policy,
    //    driven explicitly). `releaseFloorIfSpeaker` finalizes with "time_limit".
    for (const turn of active) {
      const deadline = turn.turnDeadlineAt ? new Date(turn.turnDeadlineAt).getTime() : null;
      if (deadline == null || deadline >= at) continue;
      if (await releaseFloorIfSpeaker(gid, turn.speakerId, "time_limit")) released += 1;
    }
    return released;
  }


  // ---- multilingual delivery ----
  async function activeMemberLanguages(groupId) {
    const gid = oid(groupId);
    const memberDocs = await (await col("group_members")).find({ groupId: gid, status: "active" }).toArray();
    const users = await col("users");
    const set = new Set();
    for (const m of memberDocs) {
      const u = await users.findOne({ _id: m.userId });
      const lang = (u?.language || "").trim().toLowerCase();
      if (lang) set.add(lang);
    }
    return [...set];
  }

  // WHY DID A ROOM TRANSLATE NOTHING? Reported ONCE per group+reason: a snapshot fires many
  // times per second, so per-call logging would drown the console while a per-ROOM silence kept
  // the cause invisible. Bounded (the map is dropped when it grows past 500 entries).
  const reportedReasons = new Map();
  const reportReasonOnce = (key, message, details) => {
    const signature = JSON.stringify(details);
    if (reportedReasons.get(key) === signature) return;
    if (reportedReasons.size > 500) reportedReasons.clear();
    reportedReasons.set(key, signature);
    console.warn(message, details);
  };

  // WHICH LANGUAGE IS THIS TURN SPOKEN IN?
  //
  // The turn's own `speakerLanguage` is authoritative, but a turn can legitimately lack it (data
  // written before the field existed, or a speaker whose profile had no language when the floor
  // was granted - `startRecording` stores `null` then). Those turns used to be SKIPPED entirely:
  // no translation, no diagnostic, and every reader silently kept the original language. Fall
  // back to the actor, then to the speaker's CURRENT user document; "" then means "let the
  // provider auto-detect" (Azure omits `from`).
  async function resolveSourceLanguage({ turn, actor }) {
    const fromTurn = String(turn?.speakerLanguage ?? "").trim().toLowerCase();
    if (fromTurn) return fromTurn;
    const fromActor = String(actor?.language ?? "").trim().toLowerCase();
    if (fromActor) return fromActor;
    const speakerId = turn?.speakerId ?? actor?._id;
    if (!speakerId) return "";
    try {
      const user = await (await col("users")).findOne({ _id: oid(speakerId) });
      return String(user?.language ?? "").trim().toLowerCase();
    } catch {
      return "";
    }
  }

  async function translateOne({ groupId, turnId, lang, revision, text, source, mode }) {
    const gid = oid(groupId);
    const turns = await col("group_turns");
    const key = `${revision}:${mode}`;
    const revisionPath = `translations.${lang}.revision`;
    // Dedup key: one translation per (language, revision, mode). A newer revision
    // (or the final pass) uses a different key, so neither is blocked; an older
    // live pass can never re-claim a key it already used.
    const claim = await turns.findOneAndUpdate(
      // `isDeleted` HARD STOP: a soft-deleted turn must never be repopulated by a late or
      // queued translation (a deletion clears its transcript AND translations on purpose).
      { groupId: gid, turnId, isDeleted: { $ne: true }, [`translations.${lang}.pendingKey`]: { $ne: key } },
      { $set: { [`translations.${lang}.pendingKey`]: key, [`translations.${lang}.status`]: "pending", [`translations.${lang}.updatedAt`]: now() } },
      { returnDocument: "after" }
    );
    if (!claim) return { lang, skipped: true };

    let out;
    try {
      out = await translate(text, source, lang, { mode });
    } catch (error) {
      // Isolated failure: only THIS language is marked failed; prior readable
      // text (if any) is preserved and other languages are untouched. OUT-OF-ORDER: a late
      // failure for an OLDER revision can never downgrade a newer completed translation.
      const failed = await turns.findOneAndUpdate(
        {
          groupId: gid,
          turnId,
          isDeleted: { $ne: true },
          [`translations.${lang}.pendingKey`]: key,
          ...translationFailureFilter(revisionPath, revision),
        },
        { $set: { [`translations.${lang}.status`]: "failed", [`translations.${lang}.errorCode`]: (error && error.code) || "translate_error", [`translations.${lang}.updatedAt`]: now() } },
        { returnDocument: "after" }
      );
      if (failed) emit(`group:${groupId}`, "groupTurn", publicTurn(failed));
      return { lang, failed: true };
    }
    const committed = await turns.findOneAndUpdate(
      {
        groupId: gid,
        turnId,
        isDeleted: { $ne: true },
        [`translations.${lang}.pendingKey`]: key,
        // OUT-OF-ORDER: never overwrite text that belongs to a NEWER revision (equal is
        // allowed so the final pass can replace its own live result).
        ...translationCommitFilter(revisionPath, revision),
        // A live result never replaces an already-committed final one.
        ...(mode === "final" ? {} : notDowngradeFromFinalFilter(`translations.${lang}.mode`)),
      },
      { $set: { [`translations.${lang}.text`]: out, [`translations.${lang}.revision`]: revision, [`translations.${lang}.mode`]: mode, [`translations.${lang}.status`]: "done", [`translations.${lang}.updatedAt`]: now() } },
      { returnDocument: "after" }
    );
    if (committed) emit(`group:${groupId}`, "groupTurn", publicTurn(committed));
    return { lang, done: Boolean(committed) };
  }

  async function scheduleTranslations({ groupId, turnId, revision, text, sourceLanguage, mode, onlyLanguages }) {
    const source = (sourceLanguage || "").trim().toLowerCase();
    const body = String(text ?? "").trim();
    // Silence is not a failure: an empty snapshot has nothing to translate.
    if (!body) return { translated: [], skippedReason: "empty_text" };

    const candidates = onlyLanguages
      ? onlyLanguages.map((l) => String(l).trim().toLowerCase()).filter(Boolean)
      : await activeMemberLanguages(groupId);
    // The speaker's own language is already the original text, so it is never a target. When the
    // source is UNKNOWN ("" -> provider auto-detect) nothing can be excluded; the same-language
    // echo is rejected per language and isolated, which beats translating nothing at all.
    const langs = [...new Set(candidates.filter((l) => l && l !== source))];

    if (langs.length === 0) {
      // There is genuinely nobody to translate FOR. This used to return silently, which made a
      // room with no usable member languages look exactly like a provider outage.
      const reason = source ? "no_other_languages" : "no_member_languages";
      reportReasonOnce(`${groupId}:${reason}`, "[group-turn] nothing to translate:", {
        groupId: String(groupId),
        turnId: String(turnId),
        mode: mode || "final",
        source: source || "auto-detect",
        reason,
        candidateLanguages: candidates.length,
      });
      return { translated: [], skippedReason: reason };
    }

    // QUEUE MODE: persist one durable intent per (language, revision, mode) and
    // let the dispatcher+worker translate out-of-band. The app route NEVER calls a
    // provider here; each language/revision/mode is deduplicated by the intent key.
    if (queueEnabled()) {
      for (const lang of langs) {
        await requestTranslation(
          {
            kind: "GROUP_TURN",
            groupId: String(groupId),
            turnId,
            language: lang,
            revision: revision ?? 0,
            mode,
            attempt: 1,
          },
          { direct: false }
        );
      }
      return { translated: langs, queued: true };
    }

    // DIRECT MODE (default): translate inline. Each language runs independently
    // (try/catch inside translateOne), so one failure never fails the others.
    await Promise.all(langs.map((lang) => translateOne({ groupId, turnId, lang, revision, text, source, mode })));
    return { translated: langs };
  }


  // ---- speaking turn lifecycle (server-authoritative) ----
  async function startRecording({ actor, groupId, turnId, sessionId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    const gid = oid(groupId);
    const groups = await col("groups");
    const group = await groups.findOne({ _id: gid });
    const floor = group?.floor;
    if (!floor || String(floor.turnId) !== String(turnId) || String(floor.speakerId) !== String(actor._id)) {
      throw new ApiError(403, "You do not hold the floor for this turn.");
    }
    const ts = now();
    // granted-but-not-started deadline: an expired grant cannot be started.
    if (
      floor.state === FLOOR.GRANTED &&
      floor.grantDeadlineAt &&
      new Date(floor.grantDeadlineAt).getTime() < ts.getTime()
    ) {
      await releaseFloorIfSpeaker(gid, actor._id, "start_deadline");
      throw new ApiError(409, "The start deadline for this turn has passed.");
    }
    const leaseExpiresAt = new Date(ts.getTime() + GROUP_HEARTBEAT_MS);
    // Optional per-turn duration cap (0 = off). The deadline is FIXED when the
    // recording actually starts, so renewing the lease (or re-claiming the same
    // session from another device) can never extend the turn.
    const limitMs = turnLimitOf(group);
    const resuming = floor.state === FLOOR.RECORDING && floor.turnDeadlineAt;
    const turnDeadlineAt =
      limitMs > TURN_LIMIT_OFF
        ? resuming
          ? new Date(floor.turnDeadlineAt)
          : new Date(ts.getTime() + limitMs)
        : null;
    // One active recording session per turn, across devices.
    let claimed = await groups.findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId, "floor.speakerId": actor._id, "floor.state": FLOOR.GRANTED },
      { $set: { "floor.state": FLOOR.RECORDING, "floor.sessionId": sessionId, "floor.leaseExpiresAt": leaseExpiresAt, "floor.turnDeadlineAt": turnDeadlineAt, updatedAt: ts } },
      { returnDocument: "after" }
    );
    if (!claimed) {
      const cur = await groups.findOne({ _id: gid });
      const alreadyMine =
        cur?.floor?.state === FLOOR.RECORDING &&
        String(cur.floor.turnId) === String(turnId) &&
        cur.floor.sessionId === sessionId;
      if (!alreadyMine) throw new ApiError(409, "This turn is already recording elsewhere.");
      claimed = cur;
    }
    const turns = await col("group_turns");
    const turn = await turns.findOneAndUpdate(
      { groupId: gid, turnId },
      {
        $setOnInsert: {
          groupId: gid,
          turnId,
          speakerId: actor._id,
          speakerLanguage: (actor.language || "").trim().toLowerCase() || null,
          transcript: { originalText: "", revision: 0, transcriptRevision: 0 },
          translations: {},
          startedAt: ts,
          createdAt: ts,
        },
        $set: { state: TURN_STATE.RECORDING, sessionId, updatedAt: ts, leaseExpiresAt, turnDeadlineAt },
      },
      { upsert: true, returnDocument: "after" }
    );
    emit(`group:${groupId}`, "groupFloor", { groupId: String(groupId), floor: publicFloor(claimed.floor), reason: "recording" });
    return { turn: publicTurn(turn), speakerLanguage: turn.speakerLanguage, floor: publicFloor(claimed.floor) };
  }

  // Explicit recording heartbeat. It is INDEPENDENT of transcript changes, so a
  // brief silence is never mistaken for a disconnect. It renews ONLY the current
  // authorized turn/session; revoked/removed/transferred members get 403.
  async function heartbeat({ actor, groupId, turnId, sessionId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    // A heartbeat is the most frequent signal: use it to release an over-time turn,
    // and refuse to renew a lease for a turn that just hit its duration cap.
    if (await enforceTurnDeadline(groupId)) {
      throw new ApiError(409, "The time limit for this turn has been reached.");
    }
    const gid = oid(groupId);
    const ts = now();
    const leaseExpiresAt = new Date(ts.getTime() + GROUP_HEARTBEAT_MS);
    const renewed = await (await col("groups")).findOneAndUpdate(
      {
        _id: gid,
        "floor.turnId": turnId,
        "floor.speakerId": actor._id,
        "floor.state": FLOOR.RECORDING,
        "floor.sessionId": sessionId,
      },
      { $set: { "floor.leaseExpiresAt": leaseExpiresAt, updatedAt: ts } },
      { returnDocument: "after" }
    );
    if (!renewed) throw new ApiError(403, "This speaking turn is no longer active.");
    await (await col("group_turns")).findOneAndUpdate(
      { groupId: gid, turnId, speakerId: actor._id, state: TURN_STATE.RECORDING, sessionId },
      { $set: { leaseExpiresAt, heartbeatAt: ts, updatedAt: ts } },
      { returnDocument: "after" }
    );
    return { leaseExpiresAt };
  }

  async function snapshot({ actor, groupId, turnId, sessionId, revision, originalText }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    // Time-limit guard: an over-time turn is released BEFORE any content is written.
    if (await enforceTurnDeadline(groupId)) {
      throw new ApiError(409, "The time limit for this turn has been reached.");
    }
    const gid = oid(groupId);
    const text = String(originalText || "").slice(0, MAX_TRANSCRIPT);
    // Revocation check: the floor must still be THIS turn, owned by THIS speaker,
    // in RECORDING state, with THIS session. Disabling client buttons is not
    // enough — every update is authorized here.
    const floor = (await (await col("groups")).findOne({ _id: gid }))?.floor;
    if (
      !floor ||
      String(floor.turnId) !== String(turnId) ||
      String(floor.speakerId) !== String(actor._id) ||
      floor.state !== FLOOR.RECORDING ||
      floor.sessionId !== sessionId
    ) {
      throw new ApiError(403, "This speaking turn is no longer active.");
    }
    const turns = await col("group_turns");
    const updated = await turns.findOneAndUpdate(
      {
        groupId: gid,
        turnId,
        speakerId: actor._id,
        state: TURN_STATE.RECORDING,
        sessionId,
        // A soft-deleted turn refuses every content write (its words were cleared on
        // purpose), so a snapshot racing a delete can never repopulate it.
        isDeleted: { $ne: true },
        "transcript.transcriptRevision": { $lt: revision },
      },
      { $set: { "transcript.originalText": text, "transcript.transcriptRevision": revision, "transcript.revision": revision, leaseExpiresAt: new Date(now().getTime() + GROUP_HEARTBEAT_MS), updatedAt: now() } },
      { returnDocument: "after" }
    );
    if (!updated) {
      const existing = await turns.findOne({ groupId: gid, turnId });
      if (!existing) throw new ApiError(404, "Turn not found.");
      return { outcome: "idempotent", turn: publicTurn(existing) };
    }
    // Activity also renews the floor lease (keeps a legitimately active speaker
    // alive even between explicit heartbeats).
    await (await col("groups")).findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId, "floor.speakerId": actor._id, "floor.state": FLOOR.RECORDING, "floor.sessionId": sessionId },
      { $set: { "floor.leaseExpiresAt": new Date(now().getTime() + GROUP_HEARTBEAT_MS) } },
      { returnDocument: "after" }
    );
    // 1) EMIT THE NATIVE SNAPSHOT IMMEDIATELY.
    // The listener sees the speaker's words as they are recognized, with NO provider
    // round-trip in front of them. This is what makes live captions live.
    emit(`group:${groupId}`, "groupTurn", publicTurn(updated));

    // 2) Translate the live snapshot into every active member language (mode "live", so it is
    //    deduped per revision). BEST-EFFORT: a provider or DB failure must never suppress the
    //    native caption above, nor the enriched emit below - but it must never be SILENT either:
    //    a safe CODE is logged (never the transcript) so a broken provider or lookup is visible.
    if (text.trim()) {
      // A turn recorded before the speaker had a language (or before the field existed) has no
      // `speakerLanguage`; resolving it here is the difference between translating the rest of
      // the turn and never translating it at all.
      const sourceLanguage = await resolveSourceLanguage({ turn: updated, actor });
      if (sourceLanguage && !updated.speakerLanguage) {
        // Backfill so later passes, the final pass and every reader label agree on the source.
        await turns
          .updateOne({ _id: updated._id, speakerLanguage: null }, { $set: { speakerLanguage: sourceLanguage } })
          .catch(() => {});
      }
      try {
        await scheduleTranslations({ groupId, turnId, revision, text, sourceLanguage, mode: "live" });
      } catch (error) {
        console.error("[group-turn] live translation pass failed:", {
          groupId: String(groupId),
          turnId: String(turnId),
          revision,
          code: error?.code || "translate_error",
        });
      }
    }

    // 3) Emit AGAIN with the translations attached: readers switch to their own language
    //    while the speaker is still talking (no finalize, no refresh).
    const fresh = (await turns.findOne({ groupId: gid, turnId })) ?? updated;
    emit(`group:${groupId}`, "groupTurn", publicTurn(fresh));
    return { outcome: "accepted", turn: publicTurn(fresh) };
  }


  async function finalizeTurn({ actor, groupId, turnId, sessionId, revision, originalText }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    // The cap wins over a late finalize: the turn was already finalized as over-time.
    if (await enforceTurnDeadline(groupId)) {
      throw new ApiError(409, "The time limit for this turn has been reached.");
    }
    const gid = oid(groupId);
    const groups = await col("groups");
    const floor = (await groups.findOne({ _id: gid }))?.floor;
    const holds =
      floor &&
      String(floor.turnId) === String(turnId) &&
      String(floor.speakerId) === String(actor._id) &&
      (floor.state === FLOOR.RECORDING || floor.state === FLOOR.GRANTED) &&
      (!floor.sessionId || floor.sessionId === sessionId);
    if (!holds) throw new ApiError(403, "This speaking turn is no longer active.");

    const text = String(originalText || "").slice(0, MAX_TRANSCRIPT);
    const turns = await col("group_turns");
    const finalized = await turns.findOneAndUpdate(
      { groupId: gid, turnId, speakerId: actor._id, state: TURN_STATE.RECORDING, isDeleted: { $ne: true } },
      { $set: { state: TURN_STATE.FINAL, "transcript.originalText": text, "transcript.transcriptRevision": revision, "transcript.revision": revision, finalizedAt: now(), updatedAt: now() } },
      { returnDocument: "after" }
    );
    if (!finalized) {
      const existing = await turns.findOne({ groupId: gid, turnId });
      if (existing) return { outcome: "idempotent_final", turn: publicTurn(existing) };
      throw new ApiError(404, "Turn not found.");
    }
    await groups.findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId },
      { $set: { floor: { turnId: null, speakerId: null, state: FLOOR.ENDED, grantedBy: null, grantedAt: null, sessionId: null }, updatedAt: now() } },
      { returnDocument: "after" }
    );
    await (await col("group_hands")).deleteOne({ groupId: gid, userId: actor._id });
    // The FINAL pass must be complete before the turn is emitted, so the payload every listener
    // receives already carries the text in their language - including for a turn whose source
    // language had to be resolved (see resolveSourceLanguage).
    if (text.trim()) {
      const sourceLanguage = await resolveSourceLanguage({ turn: finalized, actor });
      await scheduleTranslations({ groupId, turnId, revision, text, sourceLanguage, mode: "final" });
    }
    const fresh = await turns.findOne({ groupId: gid, turnId });
    emit(`group:${groupId}`, "groupFloor", { groupId: String(groupId), reason: "finalized" });
    emit(`group:${groupId}`, "groupTurn", publicTurn(fresh));
    return { outcome: "final", turn: publicTurn(fresh) };
  }

  async function interruptTurn({ actor, groupId, turnId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    const gid = oid(groupId);
    const membership = await getMembership(gid, actor._id);
    const group = await (await col("groups")).findOne({ _id: gid });
    const isSpeaker = group?.floor?.speakerId && String(group.floor.speakerId) === String(actor._id);
    const rank = privilegeRank({ user: actor, membership });
    if (!isSpeaker && !canActAsGroupAdmin({ actorRank: rank })) {
      throw new ApiError(403, "You cannot end this turn.");
    }
    await (await col("groups")).findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId },
      { $set: { floor: { turnId: null, speakerId: null, state: FLOOR.ENDED, grantedBy: null, grantedAt: null, sessionId: null, grantDeadlineAt: null, leaseExpiresAt: null }, updatedAt: now() } },
      { returnDocument: "after" }
    );
    const finalized = await finalizeTurnInternal({ groupId, turnId, reason: "interrupted" });
    emit(`group:${groupId}`, "groupFloor", { groupId: String(groupId), reason: "interrupted" });
    return finalized;
  }


  // ---- history ----
  // ---- typed messages (FLOOR-GATED) --------------------------------------------
  // A typed message is a FINAL `group_turns` document, so it shares the room's ONE
  // transport with speaking turns: per-reader-language translations, the `groupTurn`
  // realtime event, the (updatedAt, _id) catch-up cursor and the membership rules. It
  // consumes its OWN monotonic turn id, so it can never collide with the floor's turn
  // id (that one was allocated when the floor was granted).
  const normalizeMessageText = (originalText) => {
    const text = String(originalText ?? "").trim();
    if (!text) throw new ApiError(400, "Message text is required.");
    if (text.length > MAX_MESSAGE_TEXT) throw new ApiError(413, "Message is too long.");
    return text;
  };

  // SENDING REQUIRES THE FLOOR (see requireFloorHolder).
  async function sendGroupText({ actor, groupId, originalText }) {
    await requireParticipation(groupId, actor);
    // Lazy expiry FIRST: an over-time turn releases the floor before this post is judged,
    // so the release and the refusal can never contradict each other.
    await enforceTurnDeadline(groupId);
    await requireFloorHolder(groupId, actor);
    const text = normalizeMessageText(originalText);

    const gid = toObjectId(groupId);
    const turnId = await nextTurnId(groupId);
    const ts = now();
    const doc = {
      groupId: gid,
      turnId,
      kind: GROUP_MESSAGE_KIND.TEXT,
      speakerId: actor._id,
      speakerLanguage: (actor.language || "").trim().toLowerCase() || null,
      state: TURN_STATE.FINAL,
      transcript: { originalText: text, revision: 0, transcriptRevision: 0 },
      translations: {},
      isDeleted: false,
      startedAt: ts,
      finalizedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    };
    const turns = await col("group_turns");
    const res = await turns.insertOne(doc);
    // Translate for the room's active languages (queue-aware: queue mode persists durable
    // intents and never calls a provider from the request path). The ACTOR's language is the
    // fallback when the stored speaker language is missing.
    const messageSource = doc.speakerLanguage || String(actor?.language || "").trim().toLowerCase();
    await scheduleTranslations({
      groupId,
      turnId,
      revision: 0,
      text,
      sourceLanguage: messageSource,
      mode: "final",
    });
    const fresh =
      (await turns.findOne({ _id: res.insertedId })) ?? { ...doc, _id: res.insertedId };
    emit(`group:${groupId}`, "groupTurn", publicTurn(fresh));
    return { turn: publicTurn(fresh) };
  }

  // EDITING is TEXT ONLY and AUTHOR ONLY: a voice turn's transcript and an image are
  // refused, and a deleted message can never be rewritten.
  async function editGroupText({ actor, groupId, turnId, originalText }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    const text = normalizeMessageText(originalText);

    const gid = toObjectId(groupId);
    const turns = await col("group_turns");
    const existing = await turns.findOne({ groupId: gid, turnId });
    if (!existing) throw new ApiError(404, "Message not found.");
    if (String(existing.speakerId) !== String(actor._id)) {
      throw new ApiError(403, "You can only edit your own messages.");
    }
    if (existing.isDeleted === true) throw new ApiError(409, "A deleted message cannot be edited.");
    if ((existing.kind || GROUP_MESSAGE_KIND.VOICE) !== GROUP_MESSAGE_KIND.TEXT) {
      throw new ApiError(400, "Only text messages can be edited.");
    }

    const previousRevision = Number(existing.transcript?.transcriptRevision ?? 0);
    const revision = previousRevision + 1;
    const ts = now();
    const updated = await turns.findOneAndUpdate(
      {
        _id: existing._id,
        speakerId: actor._id,
        isDeleted: { $ne: true },
        // Optimistic guard: an edit applies to the revision it was based on, so two
        // writers can never interleave their words into one message.
        "transcript.transcriptRevision": previousRevision,
      },
      {
        $set: {
          "transcript.originalText": text,
          "transcript.transcriptRevision": revision,
          "transcript.revision": revision,
          editedAt: ts,
          updatedAt: ts,
        },
      },
      { returnDocument: "after" }
    );
    if (!updated) throw new ApiError(409, "This message changed before your edit was applied.");
    // The NEW revision re-translates (the dedup key is per revision), so every reader
    // language catches up with the edited words instead of showing the old ones.
    const editSource = updated.speakerLanguage || String(actor?.language || "").trim().toLowerCase();
    await scheduleTranslations({
      groupId,
      turnId,
      revision,
      text,
      sourceLanguage: editSource,
      mode: "final",
    });
    const fresh = (await turns.findOne({ _id: existing._id })) ?? updated;
    emit(`group:${groupId}`, "groupTurn", publicTurn(fresh));
    return { turn: publicTurn(fresh) };
  }

  // DELETING is soft, exactly like a DM: the document stays (so the timeline never shifts
  // for anyone and the catch-up cursor keeps working) but its content fields are cleared,
  // so no render path - bubble, translation or catch-up - can show the words again.
  // The AUTHOR may delete their own message; a MODERATOR (group admin / system admin) may
  // delete any, which is what a moderated room needs.
  async function deleteGroupMessage({ actor, groupId, turnId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    const membership = await requireParticipation(groupId, actor);

    const gid = toObjectId(groupId);
    const turns = await col("group_turns");
    const existing = await turns.findOne({ groupId: gid, turnId });
    if (!existing) throw new ApiError(404, "Message not found.");

    const canModerate = canActAsGroupAdmin({
      actorRank: privilegeRank({ user: actor, membership }),
    });
    if (!canDeleteTurn({ turn: existing, actorId: actor._id, canModerate })) {
      throw new ApiError(403, "You can only delete your own messages.");
    }

    // Idempotent: deleting twice changes nothing and must NOT fan out a second event.
    if (existing.isDeleted === true) {
      return { turn: publicTurn(existing), alreadyDeleted: true };
    }
    // A turn that is still RECORDING must end first: deleting it mid-turn would leave the
    // floor held by a message that no longer exists (and its finalize could not write).
    // Typed messages are FINAL by construction, so this never blocks text/image deletion.
    if (existing.state === TURN_STATE.RECORDING) {
      throw new ApiError(409, "This speaking turn is still in progress. Stop it before deleting.");
    }

    const ts = now();
    const updated = await turns.findOneAndUpdate(
      { _id: existing._id, isDeleted: { $ne: true } },
      buildTurnSoftDeleteUpdate({ now: () => ts }),
      { returnDocument: "after" }
    );
    if (!updated) {
      // Lost the race: it was already deleted between the read and the write.
      const current = await turns.findOne({ _id: existing._id });
      return {
        turn: publicTurn(current ?? { ...existing, isDeleted: true, deletedAt: ts }),
        alreadyDeleted: true,
      };
    }
    emit(`group:${groupId}`, "groupTurn", publicTurn(updated));
    return { turn: publicTurn(updated), alreadyDeleted: false };
  }

  // IMAGE SENDING also requires the floor. The file is validated by CONTENT (magic bytes,
  // never the declared type or filename), uploaded to the same `kki/messages` folder as a
  // DM image, and only then linked to a turn; a failed insert destroys EXACTLY the asset
  // this call created.
  async function sendGroupImage({ actor, groupId, file, clientId = null }) {
    await requireParticipation(groupId, actor);
    await enforceTurnDeadline(groupId);
    await requireFloorHolder(groupId, actor);

    if (typeof uploadImage !== "function") {
      throw new ApiError(500, "Image storage is not configured.");
    }
    if (!file || typeof file === "string") {
      throw new ApiError(400, "Image file is required.");
    }

    const gid = toObjectId(groupId);
    const turns = await col("group_turns");

    // Idempotency: a duplicate submit for the same client id returns the original turn
    // and never uploads or inserts twice.
    if (clientId) {
      const existing = await turns.findOne({
        groupId: gid,
        speakerId: actor._id,
        "imageMessage.clientId": clientId,
      });
      if (existing) return { turn: publicTurn(existing), duplicate: true };
    }

    const buffer = Buffer.from(await file.arrayBuffer());
    const check = validateImageBuffer(buffer, { maxBytes: MESSAGE_IMAGE_MAX_BYTES });
    if (!check.ok) {
      if (check.reason === "too_large") {
        throw new ApiError(413, `Image must be ${IMAGE_MAX_MB} MB or smaller.`);
      }
      throw new ApiError(400, `Only ${ALLOWED_IMAGE_LABEL} images are allowed.`);
    }

    let asset;
    try {
      asset = await uploadImage(buffer, { type: check.type });
    } catch {
      throw new ApiError(502, "Image upload failed. Please try again.");
    }
    if (!asset || !asset.url) {
      throw new ApiError(502, "Image upload failed. Please try again.");
    }

    const turnId = await nextTurnId(groupId);
    const ts = now();
    const doc = {
      groupId: gid,
      turnId,
      kind: GROUP_MESSAGE_KIND.IMAGE,
      speakerId: actor._id,
      speakerLanguage: (actor.language || "").trim().toLowerCase() || null,
      state: TURN_STATE.FINAL,
      // An image carries no words in any language, so it is never translated.
      imageMessage: { ...asset, clientId: clientId || null },
      translations: {},
      isDeleted: false,
      startedAt: ts,
      finalizedAt: ts,
      createdAt: ts,
      updatedAt: ts,
    };

    let insertedId;
    try {
      const res = await turns.insertOne(doc);
      insertedId = res.insertedId;
    } catch {
      if (typeof destroyImage === "function") await destroyImage(asset.publicId);
      throw new ApiError(500, "Could not save the image message.");
    }

    const fresh = (await turns.findOne({ _id: insertedId })) ?? { ...doc, _id: insertedId };
    emit(`group:${groupId}`, "groupTurn", publicTurn(fresh));
    return { turn: publicTurn(fresh), duplicate: false };
  }

  async function listTurns({ actor, groupId, limit = 50 }) {
    await requireGroupAccess(groupId, actor);
    const gid = oid(groupId);
    const turns = await col("group_turns");
    const all = await turns.find({ groupId: gid }).sort({ turnId: 1 }).toArray();
    const capped = all.slice(Math.max(0, all.length - Math.max(1, Math.min(limit, 100))));
    return capped.map(publicTurn);
  }

  // Bounded CATCH-UP for a (re)connected client.
  //
  // A turn's CONTENT can change without its turnId increasing (live snapshots and
  // final translations update the same turn), so the cursor is (updatedAt, _id):
  // strictly monotonic, page-safe, and it recovers BOTH newly created turns and
  // updates to already-known ones. `sinceTurnId` remains supported as a legacy
  // fallback. Same authorization as history; never unbounded.
  async function listTurnsSince({
    actor,
    groupId,
    sinceUpdatedAt = null,
    sinceId = null,
    sinceTurnId = 0,
    limit = 50,
  }) {
    await requireGroupAccess(groupId, actor);
    const gid = oid(groupId);
    const n = Math.max(1, Math.min(Number(limit) || 50, 100));
    const sinceTs = sinceUpdatedAt ? new Date(sinceUpdatedAt) : null;
    const sinceOid = sinceId ? oid(sinceId) : null;
    const legacyTurnId = Number(sinceTurnId) || 0;

    const turns = await col("group_turns");
    const all = await turns.find({ groupId: gid }).sort({ turnId: 1 }).toArray();

    const ts = (turn) => (turn.updatedAt ? new Date(turn.updatedAt).getTime() : 0);
    const inCursor = (turn) => {
      if (!sinceTs) {
        // Legacy/initial: everything newer than the last known turnId.
        return (turn.turnId ?? 0) > legacyTurnId;
      }
      const ut = turn.updatedAt ? new Date(turn.updatedAt) : null;
      if (!ut) return false;
      if (ut.getTime() > sinceTs.getTime()) return true;
      // Tie-breaker on _id so a page boundary never loses an update.
      if (ut.getTime() === sinceTs.getTime() && sinceOid) {
        return String(turn._id) > String(sinceOid);
      }
      return false;
    };

    const changed = all.filter(inCursor).sort((a, b) => {
      const d = ts(a) - ts(b);
      return d !== 0 ? d : String(a._id).localeCompare(String(b._id));
    });
    const page = changed.slice(0, n);
    const last = page[page.length - 1];
    return {
      turns: page.map(publicTurn),
      nextCursor: last ? { updatedAt: last.updatedAt ?? null, id: String(last._id) } : null,
      hasMore: changed.length > page.length,
    };
  }

  // Bounded, deduplicated generation of a newly-needed HISTORY language. Never
  // translates unbounded history automatically.
  async function generateHistoryLanguage({ actor, groupId, language, limit = 20 }) {
    await requireGroupAccess(groupId, actor);
    const gid = oid(groupId);
    const lang = String(language || "").trim().toLowerCase();
    if (!lang) throw new ApiError(400, "A target language is required.");
    const turns = await col("group_turns");
    const candidates = await turns
      .find({ groupId: gid, state: TURN_STATE.FINAL })
      .sort({ turnId: -1 })
      .toArray();
    let generated = 0;
    for (const turn of candidates) {
      if (generated >= Math.max(1, Math.min(limit, 50))) break;
      if (!turn.speakerLanguage || !turn.transcript?.originalText) continue;
      const existing = turn.translations?.[lang];
      if (existing && existing.status === "done") continue;
      if (lang === (turn.speakerLanguage || "").toLowerCase()) continue;
      await scheduleTranslations({
        groupId,
        turnId: turn.turnId,
        revision: turn.transcript.transcriptRevision ?? turn.transcript.revision ?? 0,
        text: turn.transcript.originalText,
        sourceLanguage: turn.speakerLanguage,
        mode: "final",
        onlyLanguages: [lang],
      });
      generated++;
    }
    return { language: lang, generated };
  }

  return {
    loadActor,
    createGroup,
    updateGroup,
    listDiscoverable,
    getGroup,
    listMembers,
    // Shared authorization guards. Exported so the MEETING (SFU) service enforces the SAME
    // membership policy from ONE implementation instead of re-deriving it.
    requireMembership,
    requireParticipation,
    requireGroupAccess,
    requireGroupAdmin,
    requestJoin,
    listJoinRequests,
    decideJoinRequest,
    assignGroupAdmin,
    removeMember,
    leaveGroup,
    raiseHand,
    lowerHand,
    lowerHandOf,
    clearHands,
    setTurnLimit,
    listHands,
    // Typed (floor-gated) messaging: send text/image, edit my own text, delete.
    sendGroupText,
    sendGroupImage,
    editGroupText,
    deleteGroupMessage,
    grantFloor,
    endTurn,
    transferFloor,
    startRecording,
    snapshot,
    finalizeTurn,
    interruptTurn,
    heartbeat,
    recoverStale,
    listTurns,
    listTurnsSince,
    generateHistoryLanguage,
    activeMemberLanguages,
  };
};

