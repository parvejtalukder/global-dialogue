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
import { normalizeLanguage, sameLanguage } from "../shared/language.js";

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

// ---- OFFICIAL MODE ("Live Show" <-> "Pre-Show Lobby") ------------------------------------
//
// Persisted on the GROUP document as `officialMode` (see ./officialMode.js for the two modes):
//
//   ON  - LIVE SHOW: every unmuted speaker gets a speakerId-scoped turn that is transcribed
//         and translated. Speakers may talk CONCURRENTLY: the floor is a moderation spotlight,
//         not a lock on the microphone.
//   OFF - PRE-SHOW LOBBY: a plain audio/video call. No voice turn is opened, so no
//         speech-to-text and no Azure request ever runs.
//
// Re-exported here because every group-facing caller/tests import them from this module.
import { defaultOfficialMode, officialModeOf } from "./officialMode.js";
export { defaultOfficialMode, officialModeOf };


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
  // The room's mode, so every client renders the same controls: Official dialogue (floor-gated
  // audio + transcription/translation) or an open call (free mic, no transcript).
  officialMode: officialModeOf(group),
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
  // BATCHED translation (ONE provider request for every target language). `translateMany`
  // returns `{ translations: { lang: text }, failures: { lang: { code, message } } }`; a
  // single-language `translateText` remains the fallback and the queue path.
  translateMany = null,
  getIO,
  runTranslation,
  // Queue-gated batched runner (shared provider slots). Optional: when absent the direct
  // `translateMany` is used (and when THAT is absent, per-language `translate`).
  runTranslationMany = null,
  // Message-image storage, injected exactly like the DB/translator/socket so the whole
  // message lifecycle stays unit-testable without Cloudinary. Wired in groupsFactory.js.
  uploadImage = null,
  destroyImage = null,
  // Best-effort SFU eviction when a member is removed or leaves (meetingFactory).
  revokeMeetingParticipant = null,
  // Best-effort SFU microphone sync when an admin flips Official mode (meetingFactory).
  syncOfficialModeMedia = null,
  // Best-effort SFU "mute all guests" / restore guest mics (meetingFactory). Never fails the moderator action.
  muteAllMeetingParticipants = null,
  allowGuestMeetingParticipants = null,
  now = () => new Date(),
  // Tests await live translation so assertions can read `turn.translations` immediately.
  // Production sets this false: the native caption is returned at once and translation
  // continues off the HTTP path.
  awaitLiveTranslations = true,
}) => {
  const col = async (name) => (await getDB()).collection(name);
  const emit = (room, event, payload) => getIO?.()?.to(room)?.emit(event, payload);
  // Translation ALWAYS goes through the shared execution path (never a bare
  // translateText when a shared path is configured).
  const translate = runTranslation || translateText;
  // BATCHED path: one provider request for all target languages. Absent in tests that only
  // inject `translateText`, in which case the per-language loop below is used unchanged.
  const translateBatch = runTranslationMany || translateMany;
  const pendingTranslations = new Set();
  const trackPendingTranslation = (promise) => {
    const tracked = Promise.resolve(promise).finally(() => pendingTranslations.delete(tracked));
    pendingTranslations.add(tracked);
    return tracked;
  };
  const flushPendingTranslations = async () => {
    await Promise.allSettled([...pendingTranslations]);
  };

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

  const idVariants = (value) => {
    const variants = [];
    if (value == null || value === "") return variants;
    variants.push(value);
    const asString = String(value);
    if (!variants.some((item) => item === asString)) variants.push(asString);
    if (ObjectId.isValid(asString)) {
      const asOid = value instanceof ObjectId ? value : new ObjectId(asString);
      if (!variants.some((item) => item instanceof ObjectId && String(item) === asString)) {
        variants.push(asOid);
      }
    }
    return variants;
  };

  const loadUsersByIds = async (ids) => {
    const lookup = [];
    const seen = new Set();
    for (const id of ids || []) {
      for (const variant of idVariants(id)) {
        const key = `${variant instanceof ObjectId ? "oid" : "str"}:${String(variant)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        lookup.push(variant);
      }
    }
    const map = new Map();
    if (lookup.length === 0) return map;
    const rows = await (await col("users")).find({ _id: { $in: lookup } }).toArray();
    for (const user of rows) map.set(String(user._id), user);
    return map;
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
    if (isSystemAdmin(actor)) {
      // A system admin is FORMALLY REGISTERED as an active member on first access (idempotent:
      // an existing active row costs no write), so the roster, the group counters and
      // `activeMemberLanguages` all agree that they are in this room.
      return (await ensureSystemAdminMembership(groupId, actor)) || null;
    }
    throw new ApiError(403, "You are not a member of this group.");
  };

  // PARTICIPATION policy — used by hands, speaking eligibility, recording,
  // updates, heartbeat and finalization: an ACTIVE member OR an authoritative
  // system admin (`users.role === "admin"`) may participate. The single speaking floor and the
  // explicit "start" action still apply. Membership-ONLY actions (e.g. Leave) keep using
  // requireMembership().
  const requireParticipation = async (groupId, actor) => {
    const membership = await getMembership(groupId, actor._id);
    if (membership) return membership;
    if (isSystemAdmin(actor)) {
      // Meeting entry, speaking and history all funnel through here, so this is also where an
      // admin becomes a real member of the room the first time they touch it.
      return (await ensureSystemAdminMembership(groupId, actor)) || null;
    }
    throw new ApiError(403, "You are not a member of this group.");
  };

  // Same policy for a TARGET user id (floor grant/transfer): an active member OR a
  // system admin may hold the floor.
  const isParticipant = async (groupId, userId) => {
    if (await getMembership(groupId, userId)) return true;
    const user = await (await col("users")).findOne({ _id: toObjectId(userId) });
    return isSystemAdmin(user);
  };

  // THE FLOOR IS A MODERATION SPOTLIGHT, not a posting or speaking lock. The 50-person show
  // removed the manual hand-off: several unmuted speakers own their own turns at once.
  // Typed messages only require active participation; the floor is a moderation spotlight.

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
    await recoverStale({ groupId });
    await enforceTurnDeadline(groupId);
    const groups = await col("groups");
    const group = await groups.findOne({ _id: oid(groupId) });
    if (!group) throw new ApiError(404, "Group not found.");
    // Opening the room REGISTERS a system admin as a real member (idempotent, no write when an
    // active row exists), so the roster they are about to receive already contains them.
    const existingMembership = await getMembership(group._id, actor._id);
    const membership = existingMembership || (await ensureSystemAdminMembership(group._id, actor));
    if (!membership) throw new ApiError(403, "You are not a member of this group.");
    if (!existingMembership) {
      // The registration just added a row and recomputed `memberCount`: re-read it, otherwise the
      // payload describes one member fewer than the roster it carries.
      const refreshed = await groups.findOne({ _id: group._id });
      if (refreshed) group.memberCount = refreshed.memberCount;
    }
    const members = await col("group_members");
    const users = await col("users");
    const memberDocs = await members.find({ groupId: group._id, status: "active" }).toArray();
    const hands = await col("group_hands");
    const handDocs = await hands.find({ groupId: group._id }).sort({ seq: 1 }).toArray();
    const userById = await loadUsersByIds([
      ...memberDocs.map((m) => m.userId),
      ...handDocs.map((h) => h.userId),
    ]);
    const roster = [];
    for (const m of memberDocs) {
      const user = userById.get(String(m.userId));
      if (user) roster.push(publicMember(user, m));
    }
    const queue = [];
    for (const h of handDocs) {
      const user = userById.get(String(h.userId));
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

  // ---- system-admin membership ----
  //
  // A SYSTEM ADMIN can enter ANY group without joining it (`requireParticipation`), which is
  // deliberate. "No row anywhere", though, has real costs: the admin is invisible to
  // `activeMemberLanguages`, absent from the member roster and the group counters, and a
  // room-specific language choice has nowhere to live - so their profile language never reached
  // the room and their `history-language` choice silently vanished.
  //
  // This registers them ONCE as a real active member. It grants them NOTHING they did not already
  // have: `privilegeRank` ranks a system admin at 100 from `users.role` alone, and every
  // membership-only action (leave, roster) is theirs to take anyway.
  //
  // Idempotent by construction: an ACTIVE row is returned untouched (no write at all), an
  // INACTIVE row is re-activated in place, and a missing row is created. `group_members` carries a
  // UNIQUE (groupId, userId) index, so a concurrent insert loses with E11000 and is resolved by
  // re-reading - a duplicate row can never appear. Writes happen ONLY in the two non-active cases.
  const SYSTEM_ADMIN_MEMBERSHIP_ROLE = "admin";

  async function ensureSystemAdminMembership(groupId, user) {
    if (!isSystemAdmin(user) || user?._id == null) return null;
    if (!ObjectId.isValid(String(groupId)) || !ObjectId.isValid(String(user._id))) return null;
    const gid = toObjectId(groupId);
    const uid = toObjectId(user._id);
    // Both id forms: rows written before normalisation store the ids as strings.
    const pair = { groupId: { $in: [gid, String(gid)] }, userId: { $in: [uid, String(uid)] } };
    const members = await col("group_members");
    const existing = await members.findOne(pair);
    if (existing?.status === "active") return existing;
    // Never register against a group that does not exist.
    const group = await (await col("groups")).findOne({ _id: gid });
    if (!group) return null;
    const ts = now();
    if (existing) {
      const revived = await members.findOneAndUpdate(
        { _id: existing._id },
        { $set: { status: "active", role: SYSTEM_ADMIN_MEMBERSHIP_ROLE, updatedAt: ts } },
        { returnDocument: "after" }
      );
      await refreshMemberCount(gid);
      invalidateLanguageCache(groupId);
      return revived || { ...existing, status: "active", role: SYSTEM_ADMIN_MEMBERSHIP_ROLE };
    }
    try {
      await members.insertOne({
        groupId: gid,
        userId: uid,
        role: SYSTEM_ADMIN_MEMBERSHIP_ROLE,
        status: "active",
        joinedAt: ts,
        addedBy: uid,
        systemAdmin: true,
      });
    } catch (error) {
      // E11000: another request registered the same admin first - use its row.
      if (String(error?.code) !== "11000") throw error;
    }
    await refreshMemberCount(gid);
    invalidateLanguageCache(groupId);
    return members.findOne(pair);
  }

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
    let released = false;
    const floor = (await (await col("groups")).findOne({ _id: gid }))?.floor;
    if (floor && floor.state === FLOOR.RECORDING && floor.turnId != null) {
      const deadline = floor.turnDeadlineAt ? new Date(floor.turnDeadlineAt).getTime() : null;
      if (deadline != null && deadline <= at) {
        released = (await releaseFloorIfSpeaker(gid, floor.speakerId, "time_limit")) || released;
      }
    }
    // Concurrent speaker-scoped turns carry their own deadline and are not tied to the floor.
    const active = await (await col("group_turns"))
      .find({ groupId: gid, state: TURN_STATE.RECORDING })
      .toArray();
    for (const turn of active) {
      const deadline = turn.turnDeadlineAt ? new Date(turn.turnDeadlineAt).getTime() : null;
      if (deadline == null || deadline > at) continue;
      if (floor?.speakerId && String(floor.speakerId) === String(turn.speakerId) && String(floor.turnId) === String(turn.turnId)) {
        continue;
      }
      await finalizeTurnInternal({ groupId, turnId: turn.turnId, reason: "time_limit" });
      released = true;
    }
    return released;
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
      // A new active member can bring a NEW reading language into the room.
      invalidateLanguageCache(groupId);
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
    invalidateLanguageCache(groupId);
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
    invalidateLanguageCache(groupId);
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
      const recording = await (await col("group_turns"))
        .find({ groupId: gid, state: TURN_STATE.RECORDING })
        .toArray();
      for (const turn of recording) {
        await (await col("group_turns")).findOneAndUpdate(
          { _id: turn._id, state: TURN_STATE.RECORDING },
          { $set: { turnDeadlineAt: null, updatedAt: ts } },
          { returnDocument: "after" }
        );
      }
    }
    emit(`group:${groupId}`, "groupFloor", {
      groupId: String(groupId),
      floor: publicFloor(updated.floor),
      turnLimitMs: value,
      reason: "turn_limit",
    });
    return { turnLimitMs: value };
  }

  // ---- official mode toggle (moderator only) ----
  //
  // See `officialModeOf` for the two modes. Switching is never cosmetic:
  //   OFF -> ON : the floor rule returns. The SFU is asked to revoke the microphone of every
  //               participant who does not hold the floor (best-effort), and every client is
  //               told immediately so it can force-mute and re-render floor controls.
  //   ON -> OFF : a turn that is recording is FINALIZED first (final transcript + translations),
  //               so an open call never leaves a half-open floor behind; then the SFU grants the
  //               microphone back to everyone.
  // Idempotent: asking for the mode the room is already in performs no write, no emit and no
  // SFU traffic.
  async function setOfficialMode({ actor, groupId, officialMode }) {
    await requireGroupAdmin(groupId, actor);
    const next = officialMode === true;
    const gid = oid(groupId);
    const ts = now();
    const groups = await col("groups");
    const before = await groups.findOne({ _id: gid });
    if (!before) throw new ApiError(404, "Group not found.");
    const defaultGroupId = await resolveDefaultGroupId(await getDB());
    const isDefaultGroup = Boolean(defaultGroupId) && String(gid) === defaultGroupId;

    if (officialModeOf(before) === next) {
      rememberOfficialMode(groupId, next);
      return { officialMode: next, changed: false, group: publicGroup(before, { isDefaultGroup }) };
    }

    const updated = await groups.findOneAndUpdate(
      { _id: gid },
      { $set: { officialMode: next, officialModeBy: actor._id, officialModeAt: ts, updatedAt: ts } },
      { returnDocument: "after" }
    );
    // Leaving official dialogue: close EVERY recording turn (concurrent speakers included)
    // WHILE the room is still in Live Show, so the closing captions still get a final
    // translation pass. Then flip the cache so the lobby cannot leak a provider call.
    if (!next) {
      await finalizeAllRecordingTurns({ groupId, reason: "official_off" });
      if (updated?.floor?.speakerId) {
        await releaseFloorIfSpeaker(gid, updated.floor.speakerId, "official_off");
      }
    }
    rememberOfficialMode(groupId, next);

    const fresh = (await groups.findOne({ _id: gid })) || updated;
    const floor = publicFloor(fresh.floor);
    const group = publicGroup(fresh, { isDefaultGroup });

    // ONE event every client already listens to, carrying the whole group so a listener that
    // only tracks `groupOfficial` still converges with one that merges `groupDetail`.
    emit(`group:${groupId}`, "groupOfficial", {
      groupId: String(groupId),
      officialMode: next,
      by: String(actor._id),
      floor,
      group,
    });
    emit(`group:${groupId}`, "groupFloor", {
      groupId: String(groupId),
      floor,
      officialMode: next,
      reason: "official_mode",
    });

    // Best-effort SFU enforcement: revoke (or restore) microphone publishing. Never fails the
    // toggle - the clients apply the same rule locally and the DB is already updated.
    if (typeof syncOfficialModeMedia === "function") {
      try {
        await syncOfficialModeMedia({
          groupId: String(groupId),
          officialMode: next,
          floorSpeakerId: floor.speakerId,
        });
      } catch {
        // the mode is authoritative in the database and broadcast above
      }
    }

    return { officialMode: next, changed: true, floor, group };
  }

  // ---- MUTE ALL GUESTS (moderator) ------------------------------------------------------
  //
  // A 50-person show needs a single, instant "everyone but the host is muted" action; asking a
  // moderator to mute 49 tiles is not a moderation tool. Two halves, both best-effort:
  //
  //   1. the SFU revokes the microphone of every GUEST (a participant whose join metadata did
  //      not grant `canSpeak`, i.e. not the host/moderator), and
  //   2. `groupMuteAll` is broadcast so every client force-mutes immediately, even if the SFU is
  //      unreachable or a participant joined after the list was read.
  //
  // The acting moderator is never muted, and the mode (show/lobby) is irrelevant: this is a
  // deliberate moderation action, not a policy.
  async function muteAllGuests({ actor, groupId }) {
    await requireGroupAdmin(groupId, actor);
    await (await col("groups")).updateOne(
      { _id: oid(groupId) },
      { $set: { guestMicsMuted: true, guestMicsMutedAt: now(), guestMicsMutedBy: actor._id, updatedAt: now() } }
    );
    let result = { muted: 0, unsupported: true };
    if (typeof muteAllMeetingParticipants === "function") {
      try {
        result = await muteAllMeetingParticipants({
          groupId: String(groupId),
          exceptIdentity: String(actor._id),
        });
      } catch {
        // The broadcast below still reaches every connected client.
        result = { muted: 0, unsupported: false, failed: true };
      }
    }
    const payload = {
      groupId: String(groupId),
      by: String(actor._id),
      muted: Number(result?.muted) || 0,
      at: now(),
    };
    emit(`group:${groupId}`, "groupMuteAll", payload);
    return { ...result, muted: payload.muted, broadcast: true };
  }

  // ---- ALLOW GUEST MICS (moderator) ----------------------------------------------------
  // Restores microphone permissions at the SFU after "Mute all guests" and notifies
  // connected clients so any "muted by host" state clears immediately.
  async function allowGuestMics({ actor, groupId }) {
    await requireGroupAdmin(groupId, actor);
    await (await col("groups")).updateOne(
      { _id: oid(groupId) },
      { $set: { guestMicsMuted: false, guestMicsAllowedAt: now(), updatedAt: now() }, $unset: { guestMicsMutedAt: "", guestMicsMutedBy: "" } }
    );
    let result = { restored: 0, unsupported: true };
    if (typeof allowGuestMeetingParticipants === "function") {
      try {
        result = await allowGuestMeetingParticipants({ groupId: String(groupId) });
      } catch {
        result = { restored: 0, unsupported: false, failed: true };
      }
    }
    const payload = {
      groupId: String(groupId),
      by: String(actor._id),
      restored: Number(result?.restored) || 0,
      at: now(),
    };
    emit(`group:${groupId}`, "groupAllowMics", payload);
    return { ...result, restored: payload.restored, broadcast: true };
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

  async function finalizeAllRecordingTurns({ groupId, reason }) {
    const turns = await col("group_turns");
    const active = await turns.find({ groupId: oid(groupId), state: TURN_STATE.RECORDING }).toArray();
    const closed = [];
    for (const turn of active) {
      const finalized = await finalizeTurnInternal({ groupId, turnId: turn.turnId, reason });
      if (finalized) closed.push(finalized);
    }
    return closed;
  }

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
    if (originalText && (await cachedOfficialMode(groupId))) {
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
      if (await releaseFloorIfSpeaker(gid, turn.speakerId, "time_limit")) {
        released += 1;
        continue;
      }
      const finalized = await finalizeTurnInternal({ groupId, turnId: turn.turnId, reason: "time_limit" });
      if (finalized) released += 1;
    }
    return released;
  }


  // ---- multilingual delivery ----
  // The GROUP-SPECIFIC reading preference a member sets with
  // `POST /api/groups/:id/history-language` (`generateHistoryLanguage`). Both spellings are
  // honoured so data written under either name keeps working.
  const READER_LANGUAGE_FIELDS = ["historyLanguage", "readerLanguage"];
  const readerPreferenceOf = (membership) => {
    for (const field of READER_LANGUAGE_FIELDS) {
      const value = normalizeLanguage(membership?.[field]);
      if (value) return value;
    }
    return "";
  };

  // ---- ROOM TARGET-LANGUAGE CACHE (50-person scale) -------------------------------------
  //
  // `activeMemberLanguages` is read on EVERY live speech snapshot (a speaker can emit several
  // per second). The lookup itself costs THREE collection scans (group prefs, memberships and
  // profile languages), so in a 50-person show it would be the single most expensive query in
  // the request path. The room's language SET changes rarely, so it is cached in memory for a
  // short TTL and INVALIDATED IMMEDIATELY on every event that can change it:
  //
  //   - a member joins / a join request is approved,
  //   - a member leaves / is removed (or an admin is registered),
  //   - `POST /history-language` records a per-room reading language.
  //
  // `GROUP_LANGUAGE_CACHE_TTL_MS=0` disables the cache (useful for debugging a stale room).
  // The cache is per SERVICE INSTANCE, so tests and separate processes never share entries.
  const LANGUAGE_CACHE_TTL_MS = (() => {
    const raw = Number(process.env.GROUP_LANGUAGE_CACHE_TTL_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 20000;
  })();
  const LANGUAGE_CACHE_MAX_ENTRIES = 500;
  const languageCache = new Map(); // String(groupId) -> { at: number, languages: string[] }
  const languageCacheStats = { hits: 0, misses: 0 };

  const invalidateLanguageCache = (groupId) => {
    if (groupId == null || groupId === "") {
      languageCache.clear();
      return;
    }
    languageCache.delete(String(groupId));
  };

  const readLanguageCache = (groupId) => {
    if (LANGUAGE_CACHE_TTL_MS <= 0) return null;
    const key = String(groupId);
    const entry = languageCache.get(key);
    if (!entry) return null;
    if (now().getTime() - entry.at >= LANGUAGE_CACHE_TTL_MS) {
      languageCache.delete(key);
      return null;
    }
    return entry.languages;
  };

  const writeLanguageCache = (groupId, languages) => {
    if (LANGUAGE_CACHE_TTL_MS <= 0) return languages;
    const key = String(groupId);
    languageCache.set(key, { at: now().getTime(), languages: [...languages] });
    // Bounded: drop the OLDEST entries instead of growing without limit in a long-lived process.
    while (languageCache.size > LANGUAGE_CACHE_MAX_ENTRIES) {
      const oldest = languageCache.keys().next().value;
      languageCache.delete(oldest);
    }
    return languages;
  };

  // ---- ROOM MODE CACHE (same reasoning as the language cache) ---------------------------
  //
  // The LIVE snapshot path must not re-read the group document just to answer "are we
  // translating right now?". A mode flip invalidates this entry immediately, so a lobby switch
  // is honoured by the very next snapshot while the steady state reads nothing.
  const OFFICIAL_CACHE_TTL_MS = 15000;
  const officialModeCache = new Map(); // String(groupId) -> { at, value }
  const officialModeCacheStats = { hits: 0, misses: 0 };

  const rememberOfficialMode = (groupId, value) => {
    officialModeCache.set(String(groupId), { at: now().getTime(), value: value === true });
    return value === true;
  };

  const cachedOfficialMode = async (groupId, groupDoc = null) => {
    const key = String(groupId);
    const entry = officialModeCache.get(key);
    if (entry && now().getTime() - entry.at < OFFICIAL_CACHE_TTL_MS) {
      officialModeCacheStats.hits += 1;
      return entry.value;
    }
    officialModeCacheStats.misses += 1;
    const group = groupDoc || (await (await col("groups")).findOne({ _id: oid(groupId) }));
    return rememberOfficialMode(groupId, officialModeOf(group));
  };

  // EVERY language the room must be translated INTO.
  //
  // THREE sources, because "who reads this room" cannot be answered from one collection:
  //   1. `groups.groupLanguagePrefs` - a per-user map written by `history-language`. This is the
  //      only place that can hold a choice made by a SYSTEM ADMIN, who participates in a room
  //      WITHOUT a membership row (see requireParticipation): their preference used to have
  //      nowhere to live, so it silently vanished and the room kept translating for nobody.
  //   2. `group_members.historyLanguage` / `readerLanguage` - the per-room choice of a member,
  //      read for BOTH ObjectId and string forms of the id (legacy rows store either).
  //   3. `users.language` - the profile default, resolved in ONE query for every id known above.
  async function computeMemberLanguages(groupId) {
    const gid = oid(groupId);
    const groupKey = String(groupId);
    const languages = [];
    const addLanguage = (value) => {
      const lang = normalizeLanguage(value);
      if (!lang) return;
      if (languages.some((existing) => sameLanguage(existing, lang))) return;
      languages.push(lang);
    };
    // String(id) -> the raw id, so a user is resolved once even if several sources mention them.
    const userIds = new Map();

    // 1. Group-level preferences (system admins included).
    const groups = await col("groups");
    const group = await groups.findOne({ _id: gid });
    for (const [userId, language] of Object.entries(group?.groupLanguagePrefs || {})) {
      addLanguage(language);
      if (userId) userIds.set(String(userId), userId);
    }

    // 2. Active memberships. `$in` covers a groupId stored as an ObjectId OR as a string.
    const memberDocs = await (await col("group_members"))
      .find({ groupId: { $in: [gid, groupKey] }, status: "active" })
      .toArray();
    for (const membership of memberDocs) {
      addLanguage(readerPreferenceOf(membership));
      if (membership.userId != null) userIds.set(String(membership.userId), membership.userId);
    }

    // 3. Profile languages, in ONE query (this runs on every live snapshot, so a per-member
    //    lookup made a 50-member room cost 50 round-trips per snapshot). Each id is supplied in
    //    BOTH forms: a preference key is a string while `users._id` is an ObjectId.
    const ids = [];
    for (const id of userIds.values()) {
      ids.push(id);
      if (typeof id === "string" && ObjectId.isValid(id)) ids.push(new ObjectId(id));
    }
    if (ids.length > 0) {
      const members = await (await col("users")).find({ _id: { $in: ids } }).toArray();
      for (const user of members) {
        addLanguage(user?.language);
      }
    }
    // Sorted so the target order (and therefore the provider call order) is deterministic.
    return languages.sort();
  }

  // Public (cached) reader: the ONE place that answers "which languages does this room need?".
  async function activeMemberLanguages(groupId) {
    const cached = readLanguageCache(groupId);
    if (cached) {
      languageCacheStats.hits += 1;
      return [...cached];
    }
    languageCacheStats.misses += 1;
    return writeLanguageCache(groupId, await computeMemberLanguages(groupId));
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
    const fromTurn = normalizeLanguage(turn?.speakerLanguage);
    if (fromTurn) return fromTurn;
    const fromActor = normalizeLanguage(actor?.language);
    if (fromActor) return fromActor;
    const speakerId = turn?.speakerId ?? actor?._id;
    if (!speakerId) return "";
    try {
      const user = await (await col("users")).findOne({ _id: oid(speakerId) });
      return normalizeLanguage(user?.language);
    } catch {
      return "";
    }
  }

  // ---- per-language claim / commit / fail primitives -----------------------------------
  //
  // The three steps are SPLIT so a BATCH can claim every language first, spend ONE provider
  // request on all of them, and then commit/fail each language independently. Their filters are
  // exactly the ones the single-language path always used, so out-of-order revisions, a late
  // live pass and a finalized turn can never downgrade one another.
  async function claimTranslation({ groupId, turnId, lang, revision, mode }) {
    const gid = oid(groupId);
    const turns = await col("group_turns");
    const key = `${revision}:${mode}`;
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
    return claim ? { groupId, turnId, lang, revision, mode, key } : null;
  }

  // Isolated failure: only THIS language is marked failed; prior readable text (if any) is
  // preserved and other languages are untouched. OUT-OF-ORDER: a late failure for an OLDER
  // revision can never downgrade a newer completed translation.
  async function failTranslation({ groupId, turnId, lang, revision, key, error }) {
    const gid = oid(groupId);
    const turns = await col("group_turns");
    const revisionPath = `translations.${lang}.revision`;
    const failed = await turns.findOneAndUpdate(
      {
        groupId: gid,
        turnId,
        isDeleted: { $ne: true },
        [`translations.${lang}.pendingKey`]: key,
        ...translationFailureFilter(revisionPath, revision),
      },
      { $set: { [`translations.${lang}.status`]: "failed", [`translations.${lang}.errorCode`]: (error && error.code) || "translate_error", [`translations.${lang}.updatedAt`]: now(), updatedAt: now() } },
      { returnDocument: "after" }
    );
    if (failed) emit(`group:${groupId}`, "groupTurn", publicTurn(failed));
    return Boolean(failed);
  }

  async function commitTranslation({ groupId, turnId, lang, revision, mode, key, text: translated }) {
    const gid = oid(groupId);
    const turns = await col("group_turns");
    const revisionPath = `translations.${lang}.revision`;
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
      { $set: { [`translations.${lang}.text`]: translated, [`translations.${lang}.revision`]: revision, [`translations.${lang}.mode`]: mode, [`translations.${lang}.status`]: "done", [`translations.${lang}.updatedAt`]: now(), updatedAt: now() } },
      { returnDocument: "after" }
    );
    if (committed) emit(`group:${groupId}`, "groupTurn", publicTurn(committed));
    return Boolean(committed);
  }

  async function translateOne({ groupId, turnId, lang, revision, text, source, mode }) {
    const claim = await claimTranslation({ groupId, turnId, lang, revision, mode });
    if (!claim) return { lang, skipped: true };
    let out;
    try {
      out = await translate(text, source, lang, { mode });
    } catch (error) {
      await failTranslation({ ...claim, error });
      return { lang, failed: true };
    }
    const committed = await commitTranslation({ ...claim, text: out });
    return { lang, done: committed };
  }

  async function scheduleTranslations({ groupId, turnId, revision, text, sourceLanguage, mode, onlyLanguages }) {
    const source = normalizeLanguage(sourceLanguage);
    const body = String(text ?? "").trim();
    // Silence is not a failure: an empty snapshot has nothing to translate.
    if (!body) return { translated: [], skippedReason: "empty_text" };

    const candidates = onlyLanguages
      ? onlyLanguages.map((l) => normalizeLanguage(l)).filter(Boolean)
      : await activeMemberLanguages(groupId);
    // The speaker's own language is already the original text, so it is never a target.
    // `sameLanguage` treats `en` and `en-US` as the same reader language. When the source is
    // UNKNOWN ("" -> provider auto-detect) nothing can be excluded.
    const langs = [...new Set(candidates.filter((l) => l && !(source && sameLanguage(l, source))))];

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

    // DIRECT MODE (default). BATCHED when a batch translator is wired (production): every
    // target language is claimed first, ONE provider request translates all of them, then each
    // language is committed or failed INDEPENDENTLY (so one bad language never fails the rest).
    if (typeof translateBatch === "function") {
      const claims = [];
      for (const lang of langs) {
        const claim = await claimTranslation({ groupId, turnId, lang, revision, mode });
        if (claim) claims.push(claim);
      }
      if (claims.length === 0) return { translated: [], skippedReason: "duplicate" };
      const claimedLangs = claims.map((claim) => claim.lang);
      let result;
      try {
        result = await translateBatch(text, source, claimedLangs, { mode });
      } catch (error) {
        // A REQUEST-level failure (transport/provider rejection): every claimed language is
        // failed with the SAME classified code, never left stuck in "pending".
        for (const claim of claims) await failTranslation({ ...claim, error });
        return { translated: claimedLangs, failed: claimedLangs.length, batched: true };
      }
      let done = 0;
      let failed = 0;
      for (const claim of claims) {
        const translated = result?.translations?.[claim.lang];
        if (typeof translated === "string" && translated) {
          if (await commitTranslation({ ...claim, text: translated })) done += 1;
        } else {
          const failure = result?.failures?.[claim.lang] || { code: "translate_error" };
          await failTranslation({ ...claim, error: failure });
          failed += 1;
        }
      }
      return { translated: claimedLangs, done, failed, batched: true };
    }

    // PER-LANGUAGE fallback (no batch translator wired). Each language runs independently
    // (try/catch inside translateOne), so one failure never fails the others.
    await Promise.all(langs.map((lang) => translateOne({ groupId, turnId, lang, revision, text, source, mode })));
    return { translated: langs };
  }


  // ---- speaking turn lifecycle (server-authoritative) ----
  //
  // SHOW MODE: a turn is SPEAKER-SCOPED, not a single global floor.
  //
  // In a 50-person virtual show, several unmuted panelists can talk at the same time. Each of
  // them opens their OWN turn (one document per speaker, keyed by `speakerId`), snapshots it and
  // finalizes it independently. The group floor remains available as a MODERATION SPOTLIGHT
  // (grant/transfer/end still work), but it no longer gates recording: a supplied `turnId` that
  // is not the caller's floor turn is ignored and the server allocates an authoritative one.
  //
  // The legacy path is preserved exactly: when the caller DOES hold the floor and passes its
  // turn id, the grant/start-deadline/lease semantics and the floor events are unchanged.
  async function startRecording({ actor, groupId, turnId, sessionId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    const gid = oid(groupId);
    const groups = await col("groups");
    const group = await groups.findOne({ _id: gid });
    // VOICE TURNS BELONG TO OFFICIAL MODE. In a pre-show lobby nobody is transcribed, so there is
    // nothing to attribute a transcript to - and no speech-to-text or translation is started.
    if (!officialModeOf(group)) {
      throw new ApiError(409, "Voice turns are only recorded in Live Show mode.", {
        code: "official_mode_required",
      });
    }
    // Prime the room-mode cache so the live snapshot path never re-reads the group document.
    rememberOfficialMode(groupId, true);
    const floor = group?.floor;
    const holdsFloor =
      Boolean(floor) &&
      floor.turnId != null &&
      String(floor.turnId) === String(turnId) &&
      String(floor.speakerId) === String(actor._id);
    // CONCURRENT SPEAKERS: no floor required. A client may send a stale/other turn id; the
    // server always returns the id it actually opened.
    if (!holdsFloor) turnId = await nextTurnId(groupId);
    const ts = now();
    // granted-but-not-started deadline: an expired grant cannot be started.
    if (
      holdsFloor &&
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
    const resuming = holdsFloor && floor.state === FLOOR.RECORDING && floor.turnDeadlineAt;
    const turnDeadlineAt =
      limitMs > TURN_LIMIT_OFF
        ? resuming
          ? new Date(floor.turnDeadlineAt)
          : new Date(ts.getTime() + limitMs)
        : null;
    let claimed = null;
    if (holdsFloor) {
      // One active recording session per FLOOR turn, across devices.
      claimed = await groups.findOneAndUpdate(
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
    } else {
      // Speaker-scoped concurrency: nothing is claimed on the floor, so two panelists (or a
      // panelist and a moderator) can record at the same time. `claimed.floor` stays the
      // authoritative floor for the response/event below.
      claimed = group;
    }
    const turns = await col("group_turns");
    const turn = await turns.findOneAndUpdate(
      { groupId: gid, turnId },
      {
        $setOnInsert: {
          groupId: gid,
          turnId,
          speakerId: actor._id,
          // A turn is ALWAYS attributed to its speaker, so a concurrent show can translate and
          // render each voice independently (the chat renders one bubble per speaker).
          kind: GROUP_MESSAGE_KIND.VOICE,
          speakerLanguage: normalizeLanguage(actor.language) || null,
          transcript: { originalText: "", revision: 0, transcriptRevision: 0 },
          translations: {},
          startedAt: ts,
          createdAt: ts,
        },
        $set: { state: TURN_STATE.RECORDING, sessionId, updatedAt: ts, leaseExpiresAt, turnDeadlineAt },
      },
      { upsert: true, returnDocument: "after" }
    );
    // Only a FLOOR turn changes the floor; a concurrent speaker-scoped turn must never overwrite
    // the moderator's spotlight with a "recording" floor event.
    if (holdsFloor) {
      emit(`group:${groupId}`, "groupFloor", { groupId: String(groupId), floor: publicFloor(claimed.floor), reason: "recording" });
    }
    return { turn: publicTurn(turn), speakerLanguage: turn.speakerLanguage, floor: publicFloor(claimed.floor) };
  }

  // Explicit recording heartbeat. It is INDEPENDENT of transcript changes, so a
  // brief silence is never mistaken for a disconnect. It renews ONLY the speaker's OWN active
  // turn/session (concurrent speakers each renew theirs); revoked/removed/transferred members
  // and closed turns get 403.
  async function heartbeat({ actor, groupId, turnId, sessionId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    await recoverStale({ groupId });
    const gid = oid(groupId);
    const ts = now();
    // A heartbeat is the most frequent signal: use it to heal an over-time FLOOR turn lazily.
    // It must never fail another speaker's concurrent turn, so the caller is only refused when
    // the turn it is renewing is the one that just expired.
    if (await enforceTurnDeadline(groupId)) {
      const stillRecording = await (await col("group_turns")).findOne({
        groupId: gid,
        turnId,
        speakerId: actor._id,
        state: TURN_STATE.RECORDING,
        sessionId,
      });
      if (!stillRecording) {
        throw new ApiError(409, "The time limit for this turn has been reached.");
      }
    }
    const leaseExpiresAt = new Date(ts.getTime() + GROUP_HEARTBEAT_MS);
    const renewedTurn = await (await col("group_turns")).findOneAndUpdate(
      { groupId: gid, turnId, speakerId: actor._id, state: TURN_STATE.RECORDING, sessionId, isDeleted: { $ne: true } },
      { $set: { leaseExpiresAt, heartbeatAt: ts, updatedAt: ts } },
      { returnDocument: "after" }
    );
    if (!renewedTurn) throw new ApiError(403, "This speaking turn is no longer active.");
    // A turn that IS the moderator's floor keeps the floor lease alive too (legacy semantics).
    await (await col("groups")).findOneAndUpdate(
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
    return { leaseExpiresAt };
  }

  async function snapshot({ actor, groupId, turnId, sessionId, revision, originalText }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    await recoverStale({ groupId });
    const gid = oid(groupId);
    // Time-limit guard: an over-time FLOOR turn is released BEFORE any content is written. It
    // never blocks a different speaker's concurrent turn.
    if (await enforceTurnDeadline(groupId)) {
      const stillRecording = await (await col("group_turns")).findOne({
        groupId: gid,
        turnId,
        speakerId: actor._id,
        state: TURN_STATE.RECORDING,
        sessionId,
      });
      if (!stillRecording) {
        throw new ApiError(409, "The time limit for this turn has been reached.");
      }
    }
    const text = String(originalText || "").slice(0, MAX_TRANSCRIPT);
    // Revocation check: the TURN must still belong to THIS speaker, in RECORDING state, with
    // THIS session. Concurrent speakers each own their own turn, so this is the authorization -
    // no single floor is consulted (disabling client buttons is never enough).
    const turns = await col("group_turns");
    const owned = await turns.findOne({
      groupId: gid,
      turnId,
      speakerId: actor._id,
      state: TURN_STATE.RECORDING,
      sessionId,
      isDeleted: { $ne: true },
    });
    if (!owned) throw new ApiError(403, "This speaking turn is no longer active.");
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
    // Activity also renews the floor lease when this turn IS the floor's turn (keeps a
    // legitimately active speaker alive even between explicit heartbeats).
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
    //    native caption above. Production does NOT await this on the HTTP path, so LiveKit
    //    audio and the native caption stay independent of Azure latency.
    //
    //    PRE-SHOW LOBBY: the native caption is still delivered, but NO provider call is made.
    const translateLive = async () => {
      if (!(text.trim() && (await cachedOfficialMode(groupId)))) {
        return publicTurn(updated);
      }
      const sourceLanguage = await resolveSourceLanguage({ turn: updated, actor });
      if (sourceLanguage && !updated.speakerLanguage) {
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
      const fresh = (await turns.findOne({ groupId: gid, turnId })) ?? updated;
      emit(`group:${groupId}`, "groupTurn", publicTurn(fresh));
      return publicTurn(fresh);
    };

    if (awaitLiveTranslations) {
      const translated = await translateLive();
      return { outcome: "accepted", turn: translated };
    }
    trackPendingTranslation(translateLive());
    return { outcome: "accepted", turn: publicTurn(updated) };
  }


  async function finalizeTurn({ actor, groupId, turnId, sessionId, revision, originalText }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    if (!sessionId) throw new ApiError(400, "A speaking session is required.");
    const gid = oid(groupId);
    const groups = await col("groups");
    const turns = await col("group_turns");
    // The cap wins over a late finalize for the FLOOR turn; a concurrent speaker's own turn is
    // unaffected.
    if (await enforceTurnDeadline(groupId)) {
      const stillRecording = await turns.findOne({
        groupId: gid,
        turnId,
        speakerId: actor._id,
        state: TURN_STATE.RECORDING,
      });
      if (!stillRecording) {
        throw new ApiError(409, "The time limit for this turn has been reached.");
      }
    }
    // AUTHORIZATION is the TURN itself: it must belong to this speaker and this session. The
    // floor is no longer required (concurrent speakers each close their own turn).
    const owned = await turns.findOne({
      groupId: gid,
      turnId,
      speakerId: actor._id,
      sessionId,
    });
    if (!owned) throw new ApiError(403, "This speaking turn is no longer active.");

    const text = String(originalText || "").slice(0, MAX_TRANSCRIPT);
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
    // Release the moderator's floor ONLY when the finalized turn was the floor's turn; a
    // concurrent panelist finishing must never clear someone else's spotlight.
    const releasedFloor = await groups.findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId },
      { $set: { floor: { turnId: null, speakerId: null, state: FLOOR.ENDED, grantedBy: null, grantedAt: null, sessionId: null }, updatedAt: now() } },
      { returnDocument: "after" }
    );
    await (await col("group_hands")).deleteOne({ groupId: gid, userId: actor._id });
    // The FINAL pass must be complete before the turn is emitted, so the payload every listener
    // receives already carries the text in their language - including for a turn whose source
    // language had to be resolved (see resolveSourceLanguage). A lobby never spends on it.
    if (text.trim() && (await cachedOfficialMode(groupId))) {
      const sourceLanguage = await resolveSourceLanguage({ turn: finalized, actor });
      await scheduleTranslations({ groupId, turnId, revision, text, sourceLanguage, mode: "final" });
    }
    const fresh = await turns.findOne({ groupId: gid, turnId });
    // A speaker-scoped turn closing is NOT a floor change: emitting `groupFloor` for it would
    // make every other client re-evaluate a floor that never moved (and, in the old wiring,
    // force-mute a concurrent speaker). Only the floor's own turn announces a floor release.
    if (releasedFloor) {
      emit(`group:${groupId}`, "groupFloor", {
        groupId: String(groupId),
        floor: publicFloor(releasedFloor.floor),
        reason: "finalized",
      });
    }
    emit(`group:${groupId}`, "groupTurn", publicTurn(fresh));
    return { outcome: "final", turn: publicTurn(fresh) };
  }

  async function interruptTurn({ actor, groupId, turnId }) {
    turnId = toTurnId(turnId); // URL-path turn ids are strings; the stored id is a number
    await requireParticipation(groupId, actor);
    const gid = oid(groupId);
    const turns = await col("group_turns");
    // The TURN decides who may end it: its speaker, or a moderator. A concurrent speaker can
    // therefore never be interrupted by another panelist.
    const turn = await turns.findOne({ groupId: gid, turnId });
    if (!turn) throw new ApiError(404, "Turn not found.");
    const membership = await getMembership(gid, actor._id);
    const isSpeaker = String(turn.speakerId) === String(actor._id);
    const rank = privilegeRank({ user: actor, membership });
    if (!isSpeaker && !canActAsGroupAdmin({ actorRank: rank })) {
      throw new ApiError(403, "You cannot end this turn.");
    }
    const released = await (await col("groups")).findOneAndUpdate(
      { _id: gid, "floor.turnId": turnId },
      { $set: { floor: { turnId: null, speakerId: null, state: FLOOR.ENDED, grantedBy: null, grantedAt: null, sessionId: null, grantDeadlineAt: null, leaseExpiresAt: null }, updatedAt: now() } },
      { returnDocument: "after" }
    );
    const finalized = await finalizeTurnInternal({ groupId, turnId, reason: "interrupted" });
    emit(`group:${groupId}`, "groupFloor", {
      groupId: String(groupId),
      floor: publicFloor(released?.floor),
      reason: "interrupted",
    });
    return finalized;
  }


  // ---- history ----
  // ---- typed messages (member-gated, translated like a spoken turn) -----------------------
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

  // SENDING requires active participation (membership). The floor is a moderation spotlight, not
  // a posting lock: a 50-person show needs its chat to work while several people speak.
  async function sendGroupText({ actor, groupId, originalText }) {
    await requireParticipation(groupId, actor);
    // Lazy expiry FIRST: an over-time floor turn is released before this post is judged.
    await enforceTurnDeadline(groupId);
    const text = normalizeMessageText(originalText);

    const gid = toObjectId(groupId);
    const turnId = await nextTurnId(groupId);
    const ts = now();
    const doc = {
      groupId: gid,
      turnId,
      kind: GROUP_MESSAGE_KIND.TEXT,
      speakerId: actor._id,
      speakerLanguage: normalizeLanguage(actor.language) || null,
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
    //
    // PRE-SHOW LOBBY (`officialMode === false`) spends NOTHING on translation: the message is
    // stored and delivered in its original language, and the mode flip translates nothing
    // retroactively. This is what makes a casual lobby free.
    const groupNow = await (await col("groups")).findOne({ _id: gid });
    if (officialModeOf(groupNow)) {
      const messageSource = doc.speakerLanguage || normalizeLanguage(actor?.language);
      await scheduleTranslations({
        groupId,
        turnId,
        revision: 0,
        text,
        sourceLanguage: messageSource,
        mode: "final",
      });
    }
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
    // language catches up with the edited words instead of showing the old ones. A PRE-SHOW
    // LOBBY spends nothing: the edited text is delivered in its original language.
    const groupNow = await (await col("groups")).findOne({ _id: gid });
    if (officialModeOf(groupNow)) {
      const editSource = updated.speakerLanguage || normalizeLanguage(actor?.language);
      await scheduleTranslations({
        groupId,
        turnId,
        revision,
        text,
        sourceLanguage: editSource,
        mode: "final",
      });
    }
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

  // IMAGE SENDING also requires participation. The file is validated by CONTENT (magic bytes,
  // never the declared type or filename), uploaded to the same `kki/messages` folder as a
  // DM image, and only then linked to a turn; a failed insert destroys EXACTLY the asset
  // this call created.
  async function sendGroupImage({ actor, groupId, file, clientId = null }) {
    await requireParticipation(groupId, actor);
    await enforceTurnDeadline(groupId);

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
      speakerLanguage: normalizeLanguage(actor.language) || null,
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
    const n = Math.max(1, Math.min(Number(limit) || 50, 100));
    const turns = await col("group_turns");
    const newest = await turns.find({ groupId: gid }).sort({ turnId: -1 }).limit(n).toArray();
    return newest.reverse().map(publicTurn);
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
    const filter = { groupId: gid };
    if (sinceTs && !Number.isNaN(sinceTs.getTime())) {
      filter.updatedAt = { $gte: sinceTs };
    }
    const scanLimit = Math.min(500, Math.max(n * 4, n));
    const all = await turns.find(filter).sort({ updatedAt: 1, turnId: 1 }).limit(scanLimit).toArray();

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
  //
  // It also REMEMBERS the choice: the language is stored on the member's membership document,
  // which is exactly where `activeMemberLanguages` reads it back from. Without that write a
  // reader could switch the room to Bengali and still contribute NO target language, so an
  // English turn (in a room of English profiles) had nothing to translate into.
  async function generateHistoryLanguage({ actor, groupId, language, limit = 20 }) {
    await requireGroupAccess(groupId, actor);
    const gid = oid(groupId);
    const lang = normalizeLanguage(language);
    if (!lang) throw new ApiError(400, "A target language is required.");

    // 1) PERSIST THE CHOICE - in TWO places, because a participant is not always a member:
    //    a. `groups.groupLanguagePrefs[userId]`: the authoritative per-user preference. A SYSTEM
    //       ADMIN joins a room without a `group_members` row (requireParticipation), so a
    //       membership-only write matched 0 documents and the choice silently disappeared - which
    //       is exactly why a Bengali admin still saw "nothing to translate" after a successful
    //       backfill.
    //    b. `group_members.historyLanguage`: mirrored when the caller IS a member, so existing
    //       data/readers keep working unchanged.
    const prefKey = String(actor?._id ?? "");
    let savedOnGroup = false;
    let savedOnMembership = false;
    if (prefKey) {
      const groups = await col("groups");
      const stored = await groups.updateOne(
        { _id: gid },
        { $set: { [`groupLanguagePrefs.${prefKey}`]: lang, updatedAt: now() } }
      );
      savedOnGroup = (stored?.matchedCount ?? 0) > 0;

      const memberships = await col("group_members");
      const mirrored = await memberships.updateOne(
        // Both id forms: legacy rows store the group id (and sometimes the user id) as strings.
        { groupId: { $in: [gid, String(groupId)] }, userId: oid(actor._id), status: "active" },
        { $set: { historyLanguage: lang, historyLanguageAt: now() } }
      );
      savedOnMembership = (mirrored?.matchedCount ?? 0) > 0;
      // Deliberately NOT touching `users.language`: that is the member's PROFILE language and it
      // governs every other room and DM. A room-specific choice must stay room-specific.
    }

    // The room's target-language SET just changed: the very next live snapshot must see it,
    // without waiting for the cache TTL (that is what makes a 1-tap language switch instant).
    invalidateLanguageCache(groupId);

    // 2) Backfill recent FINAL turns AND the turn being recorded right now, so a reader who
    //    switches mid-turn sees the current caption in their language immediately. The active
    //    turn is written as `live` (never `final`), because a `final` marker would block the
    //    next live snapshot from updating it (notDowngradeFromFinalFilter).
    const turns = await col("group_turns");
    const budget = Math.max(1, Math.min(Number(limit) || 20, 50));
    const candidates = await turns
      .find({ groupId: gid, state: { $in: [TURN_STATE.FINAL, TURN_STATE.RECORDING] } })
      .sort({ turnId: -1 })
      .limit(budget)
      .toArray();
    let generated = 0;
    for (const turn of candidates) {
      if (generated >= budget) break;
      if (!turn.speakerLanguage || !turn.transcript?.originalText) continue;
      const existing = turn.translations?.[lang];
      if (existing && existing.status === "done") continue;
      if (sameLanguage(lang, turn.speakerLanguage)) continue;
      await scheduleTranslations({
        groupId,
        turnId: turn.turnId,
        revision: turn.transcript.transcriptRevision ?? turn.transcript.revision ?? 0,
        text: turn.transcript.originalText,
        sourceLanguage: turn.speakerLanguage,
        mode: turn.state === TURN_STATE.RECORDING ? "live" : "final",
        onlyLanguages: [lang],
      });
      generated++;
    }
    return { language: lang, generated, saved: savedOnGroup || savedOnMembership, savedOnGroup, savedOnMembership };
  }

  // Profile language changed: keep room overrides aligned with `users.language` and drop
  // every affected room-language cache so the next snapshot sees the new reader language.
  async function onUserLanguageChanged({ userId, language }) {
    const lang = normalizeLanguage(language);
    if (!userId || !lang) return { updated: 0 };
    const uidVariants = idVariants(userId);
    const memberships = await (await col("group_members"))
      .find({ userId: { $in: uidVariants }, status: "active" })
      .toArray();
    const groups = await col("groups");
    let updated = 0;
    for (const membership of memberships) {
      const groupId = membership.groupId;
      await (await col("group_members")).updateOne(
        { _id: membership._id },
        { $set: { historyLanguage: lang, historyLanguageAt: now() } }
      );
      await groups.updateOne(
        { _id: groupId instanceof ObjectId ? groupId : oid(groupId) },
        { $set: { [`groupLanguagePrefs.${String(userId)}`]: lang, updatedAt: now() } }
      );
      invalidateLanguageCache(groupId);
      updated += 1;
    }
    return { updated, language: lang };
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
    // System admins are registered as active members on first contact (idempotent).
    ensureSystemAdminMembership,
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
    // Official dialogue <-> open call (moderator only).
    setOfficialMode,
    // Moderator: revoke/close every guest microphone in one tap, or restore guest mics.
    muteAllGuests,
    allowGuestMics,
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
    onUserLanguageChanged,
    activeMemberLanguages,
    flushPendingTranslations,
    // Room target-language cache introspection (tests + ops): a HIT proves the 50-person live
    // path did not re-scan the database.
    languageCacheStats: () => ({ ...languageCacheStats, size: languageCache.size }),
    invalidateLanguageCache,
    // Room-mode cache introspection (tests + ops).
    officialModeCacheStats: () => ({ ...officialModeCacheStats, size: officialModeCache.size }),
  };
};

