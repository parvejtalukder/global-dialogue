// Group index plan + a read-only preflight verifier.
//
// Mocked tests CANNOT prove uniqueness. Duplicate prevention for concurrent
// joins/hands inserts relies on these UNIQUE indexes existing in the database.
// Run the preflight (scripts/verify-indexes.mjs) against a real DB before
// relying on duplicate prevention; create indexes in a maintenance window only.
export const GROUP_INDEX_PLAN = [
  // Exactly ONE group may be flagged as the default (meeting-enabled) group. A unique
  // PARTIAL index enforces that in the database itself, so a duplicate `isDefault: true`
  // write fails instead of silently creating a second meeting room.
  {
    collection: "groups",
    key: { isDefault: 1 },
    options: { unique: true, partialFilterExpression: { isDefault: true }, name: "uniq_default_group" },
  },
  // One LIVE meeting record per group (see lib/server/meeting.js).
  { collection: "group_meetings", key: { groupId: 1, status: 1 }, options: { name: "meeting_by_group_status" } },
  { collection: "group_members", key: { groupId: 1, userId: 1 }, options: { unique: true, name: "uniq_group_member" } },
  { collection: "group_members", key: { userId: 1, status: 1 }, options: { name: "member_by_user" } },
  { collection: "group_join_requests", key: { groupId: 1, userId: 1 }, options: { unique: true, name: "uniq_group_request" } },
  { collection: "group_join_requests", key: { groupId: 1, status: 1 }, options: { name: "request_by_status" } },
  { collection: "group_hands", key: { groupId: 1, userId: 1 }, options: { unique: true, name: "uniq_group_hand" } },
  { collection: "group_hands", key: { groupId: 1, seq: 1 }, options: { name: "hand_by_seq" } },
  { collection: "group_turns", key: { groupId: 1, turnId: 1 }, options: { unique: true, name: "uniq_group_turn" } },
  { collection: "group_turns", key: { groupId: 1, state: 1, updatedAt: 1 }, options: { name: "turn_by_state" } },
  { collection: "groups", key: { createdAt: 1 }, options: { name: "group_by_created" } },
];

const keyString = (key) =>
  Object.entries(key || {})
    .map(([k, v]) => `${k}:${v}`)
    .sort()
    .join(",");

export const verifyIndexes = async (db, plan = GROUP_INDEX_PLAN) => {
  const report = { ok: true, missing: [], wrong: [] };
  for (const spec of plan) {
    let existing = [];
    try {
      existing = await db.collection(spec.collection).listIndexes().toArray();
    } catch {
      existing = [];
    }
    const want = keyString(spec.key);
    const match = existing.find((ix) => keyString(ix.key) === want);
    if (!match) {
      report.missing.push(`${spec.collection} {${want}}`);
    } else if (spec.options.unique && !match.unique) {
      report.wrong.push(`${spec.collection} {${want}} must be UNIQUE`);
    }
  }
  report.ok = report.missing.length === 0 && report.wrong.length === 0;
  return report;
};
