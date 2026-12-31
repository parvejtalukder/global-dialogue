// Shared fixture for SHOW-MODE tests: a small but faithful in-memory Mongo (nested paths,
// $set/$setOnInsert/$unset/$inc, $in/$ne/$lt/$exists, sort/limit) plus a group world with a
// moderator, a speaker and readers. No mongodb server, no SFU, no network.
import { ObjectId } from "mongodb";

import { createGroupService } from "../../../src/lib/server/groups.js";

const getPath = (doc, path) =>
  String(path)
    .split(".")
    .reduce((cur, key) => (cur == null ? undefined : cur[key]), doc);

const setPath = (doc, path, value) => {
  const keys = String(path).split(".");
  let cur = doc;
  for (const key of keys.slice(0, -1)) {
    if (cur[key] == null || typeof cur[key] !== "object") cur[key] = {};
    cur = cur[key];
  }
  cur[keys[keys.length - 1]] = value;
};

const unsetPath = (doc, path) => {
  const keys = String(path).split(".");
  let cur = doc;
  for (const key of keys.slice(0, -1)) {
    if (cur == null || typeof cur !== "object") return;
    cur = cur[key];
  }
  if (cur && typeof cur === "object") delete cur[keys[keys.length - 1]];
};

const isOperatorObject = (cond) =>
  cond != null &&
  typeof cond === "object" &&
  !Array.isArray(cond) &&
  !(cond instanceof ObjectId) &&
  !(cond instanceof Date);

const same = (left, right) => {
  if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
  return left === right;
};

const matches = (doc, filter = {}) => {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!Array.isArray(cond) || !cond.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    const value = getPath(doc, key);
    if (cond === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (isOperatorObject(cond)) {
      if ("$exists" in cond && Boolean(value !== undefined) !== Boolean(cond.$exists)) return false;
      if ("$ne" in cond && same(value, cond.$ne)) return false;
      if ("$in" in cond && !cond.$in.some((candidate) => same(value, candidate))) return false;
      const comparable = (item) => (item instanceof Date ? item.getTime() : item);
      if ("$lt" in cond && !(comparable(value) < comparable(cond.$lt))) return false;
      if ("$lte" in cond && !(comparable(value) <= comparable(cond.$lte))) return false;
      if ("$gt" in cond && !(comparable(value) > comparable(cond.$gt))) return false;
      if ("$gte" in cond && !(comparable(value) >= comparable(cond.$gte))) return false;
      continue;
    }
    if (!same(value, cond)) return false;
  }
  return true;
};

const applyUpdate = (row, update = {}) => {
  for (const [path, value] of Object.entries(update.$set || {})) setPath(row, path, value);
  for (const [path, value] of Object.entries(update.$setOnInsert || {})) {
    if (getPath(row, path) === undefined) setPath(row, path, value);
  }
  for (const [path, value] of Object.entries(update.$inc || {})) {
    setPath(row, path, (Number(getPath(row, path)) || 0) + Number(value));
  }
  for (const path of Object.keys(update.$unset || {})) unsetPath(row, path);
  return row;
};

const createCollection = (rows) => ({
  async findOne(filter = {}) {
    const row = rows.find((candidate) => matches(candidate, filter));
    return row ? { ...row } : null;
  },
  find(filter = {}) {
    const matched = rows.filter((candidate) => matches(candidate, filter)).map((row) => ({ ...row }));
    const cursor = {
      async toArray() {
        return matched;
      },
      sort(spec = {}) {
        const [key, direction] = Object.entries(spec)[0] || [];
        if (key) {
          matched.sort((left, right) => {
            const a = getPath(left, key);
            const b = getPath(right, key);
            if (a === b) return 0;
            return (a > b ? 1 : -1) * (direction === -1 ? -1 : 1);
          });
        }
        return cursor;
      },
      limit(count) {
        matched.splice(Math.max(0, Number(count) || 0));
        return cursor;
      },
    };
    return cursor;
  },
  async findOneAndUpdate(filter = {}, update = {}, options = {}) {
    let row = rows.find((candidate) => matches(candidate, filter));
    if (!row && options.upsert) {
      row = { ...filter };
      rows.push(row);
    }
    if (!row) return null;
    applyUpdate(row, update);
    return { ...row };
  },
  async insertOne(doc) {
    const row = { _id: doc._id ?? new ObjectId(), ...doc };
    rows.push(row);
    return { insertedId: row._id };
  },
  async updateOne(filter = {}, update = {}) {
    const row = rows.find((candidate) => matches(candidate, filter));
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdate(row, update);
    return { matchedCount: 1, modifiedCount: 1 };
  },
  async deleteOne(filter = {}) {
    const index = rows.findIndex((candidate) => matches(candidate, filter));
    if (index >= 0) rows.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  },
  async deleteMany(filter = {}) {
    let deleted = 0;
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (matches(rows[index], filter)) {
        rows.splice(index, 1);
        deleted += 1;
      }
    }
    return { deletedCount: deleted };
  },
  async countDocuments(filter = {}) {
    return rows.filter((candidate) => matches(candidate, filter)).length;
  },
});


// A ready-to-drive room. `officialMode` is explicit here (the production default is ON for a group
// that predates the field; this fixture states the mode it tests).
export const createGroupWorld = ({
  officialMode = true,
  speakerLanguage = "bn",
  readers = ["en", "hi"],
  translateManyImpl = null,
  muteAllGuestsImpl = null,
  allowGuestMicsImpl = null,
  awaitLiveTranslations = true,
} = {}) => {
  const store = {
    groups: [],
    group_members: [],
    group_turns: [],
    users: [],
    group_hands: [],
    counters: [],
  };
  const db = { collection: (name) => createCollection((store[name] ||= [])) };

  const groupId = new ObjectId();
  const adminId = new ObjectId();
  const speakerId = new ObjectId();
  const events = [];

  const admin = { _id: adminId, displayName: "Host", language: "en", role: "reader" };
  const speaker = { _id: speakerId, displayName: "Speaker", language: speakerLanguage, role: "reader" };
  const memberActors = readers.map((language) => ({
    _id: new ObjectId(),
    displayName: `Reader ${language}`,
    language,
    role: "reader",
  }));

  store.groups.push({
    _id: groupId,
    name: "Global Dialogue",
    isDefault: true,
    status: "active",
    officialMode,
    memberCount: 2 + memberActors.length,
    turnLimitMs: 0,
    floor: { turnId: null, speakerId: null, state: "idle", grantedBy: null, grantedAt: null, sessionId: null },
    createdAt: new Date(),
  });
  store.users.push(admin, speaker, ...memberActors);
  store.group_members.push({
    _id: new ObjectId(),
    groupId,
    userId: adminId,
    status: "active",
    role: "groupAdmin",
    joinedAt: new Date(),
  });
  store.group_members.push({ _id: new ObjectId(), groupId, userId: speakerId, status: "active", role: "member" });
  for (const reader of memberActors) {
    store.group_members.push({ _id: new ObjectId(), groupId, userId: reader._id, status: "active", role: "member" });
  }

  // Two translation recorders: the per-language path and the BATCHED path production wires
  // (`translateMany`). The batch answers every target, exactly like one Azure request would.
  const singleCalls = [];
  const batchCalls = [];
  const muteAllCalls = [];
  const allowMicsCalls = [];
  const translateText = async (text, source, target, options = {}) => {
    singleCalls.push({ source, target, mode: options.mode });
    return `[${target}] ${String(text).length}`;
  };
  const translateMany = async (text, source, targets, options = {}) => {
    batchCalls.push({ source, targets: [...targets], mode: options.mode });
    if (translateManyImpl) return translateManyImpl({ text, source, targets, options });
    const translations = {};
    for (const target of targets) translations[target] = `[${target}] ${String(text).length}`;
    return { translations, failures: {} };
  };

  const service = createGroupService({
    getDB: async () => db,
    translateText,
    translateMany,
    runTranslation: null,
    // SFU "mute all guests" / restore guest mics: recorded so tests can assert the sweep reached it.
    muteAllMeetingParticipants: muteAllGuestsImpl
      ? async (args) => {
          muteAllCalls.push(args);
          return muteAllGuestsImpl(args);
        }
      : null,
    allowGuestMeetingParticipants: allowGuestMicsImpl
      ? async (args) => {
          allowMicsCalls.push(args);
          return allowGuestMicsImpl(args);
        }
      : null,
    getIO: () => ({
      to: () => ({ emit: (event, payload) => events.push({ event, payload }) }),
      in: () => ({ socketsLeave: () => {} }),
    }),
    now: () => new Date(),
    awaitLiveTranslations,
  });

  return {
    store,
    db,
    service,
    groupId,
    admin,
    speaker,
    readers: memberActors,
    events,
    singleCalls,
    batchCalls,
    muteAllCalls,
    allowMicsCalls,
    group: () => store.groups.find((row) => String(row._id) === String(groupId)),
    turn: (turnId) => store.group_turns.find((row) => String(row.turnId) === String(turnId)),
    start: (actor, sessionId) => service.startRecording({ actor, groupId, turnId: null, sessionId }),
    snapshot: (actor, turnId, sessionId, revision, originalText) =>
      service.snapshot({ actor, groupId, turnId, sessionId, revision, originalText }),
    finalize: (actor, turnId, sessionId, revision, originalText) =>
      service.finalizeTurn({ actor, groupId, turnId, sessionId, revision, originalText }),
  };
};
