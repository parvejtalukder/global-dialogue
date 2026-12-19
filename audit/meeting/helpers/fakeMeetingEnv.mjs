// Shared fixture for the group-meeting service tests: an in-memory database that supports
// EXACTLY the shapes the service uses, plus a fake LiveKit adapter that records calls.
// No network, no SFU, no Redis, no mongodb server.
import { ObjectId } from "mongodb";

import { createMeetingService } from "../../../src/lib/server/meeting.js";
import { ApiError } from "../../../src/lib/server/http.js";

export const DEFAULT_ID = new ObjectId();
export const OTHER_ID = new ObjectId();
export const ACTOR = {
  _id: new ObjectId(),
  displayName: "Ayesha",
  photoURL: "https://cdn.test/a.png",
  language: "bn",
  role: "reader",
};
export const MEMBER = { status: "active", role: "member" };
export const GROUP_ADMIN = { status: "active", role: "groupAdmin" };

export const createFakeDb = () => {
  const store = { groups: [], group_meetings: [] };
  const matches = (row, filter) =>
    Object.entries(filter).every(([key, value]) => String(row[key]) === String(value));
  const collection = (name) => {
    const rows = (store[name] ||= []);
    return {
      async findOne(filter = {}) {
        const found = rows.find((row) => matches(row, filter));
        return found ? { ...found } : null;
      },
      async findOneAndUpdate(filter, update = {}, options = {}) {
        let row = rows.find((candidate) => matches(candidate, filter));
        if (!row && options.upsert) {
          row = { ...filter };
          rows.push(row);
        }
        if (!row) return null;
        if (update.$setOnInsert) Object.assign(row, update.$setOnInsert);
        if (update.$set) Object.assign(row, update.$set);
        return { ...row };
      },
    };
  };
  return { db: { collection }, store };
};

export const makeService = ({
  defaultId = DEFAULT_ID,
  membership = MEMBER,
  admin = false,
  configured = true,
  floor = { turnId: null, speakerId: null, state: "idle" },
  removeThrows = false,
  participants = [{ identity: "someone" }],
} = {}) => {
  const { db, store } = createFakeDb();
  store.groups.push({ _id: DEFAULT_ID, name: "Global Dialogue", floor });
  const calls = { token: 0, participation: 0, admin: 0, removed: null, deleted: null, tokenArgs: null, permissions: [] };

  const service = createMeetingService({
    getDB: async () => db,
    getIO: () => null,
    now: () => new Date("2026-01-01T00:00:00.000Z"),
    requireParticipation: async (groupId, actor) => {
      calls.participation += 1;
      // Mirrors groups.js#requireParticipation: an ACTIVE member **or** a system admin
      // (who participates without a membership document).
      if (actor?.role === "admin") return null;
      if (!membership) throw new ApiError(403, "You are not a member of this group.");
      return membership;
    },
    requireGroupAdmin: async () => {
      calls.admin += 1;
      if (!admin) throw new ApiError(403, "Group administrator only.");
      return GROUP_ADMIN;
    },
    issueToken: async (args) => {
      calls.token += 1;
      calls.tokenArgs = args;
      return "tok-123";
    },
    removeParticipant: async (args) => {
      calls.removed = args;
      if (removeThrows) throw new Error("sfu down");
      return { ok: true };
    },
    deleteRoom: async (args) => {
      calls.deleted = args;
      return { ok: true };
    },
    listParticipants: async () => ({ ok: true, participants }),
    // SFU publish-permission updates (Official mode sync + Mute all guests).
    updateParticipantPermissions: async (args) => {
      calls.permissions.push(args);
      return { ok: true };
    },
    readConfig: () =>
      configured
        ? { configured: true, url: "wss://livekit.test", apiKey: "key", apiSecret: "secret" }
        : { configured: false, url: "", apiKey: "", apiSecret: "" },
    resolveDefaultId: async () => (defaultId ? String(defaultId) : ""),
  });

  return { service, store, calls };
};
