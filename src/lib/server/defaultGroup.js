// THE SINGLE DEFAULT GROUP ("Global Dialogue").
//
// Video meetings are enabled for exactly ONE group: the canonical Global Dialogue room.
// That has to be decided by the DATABASE, never by a client flag, and there must never be
// two of them. Three pieces implement that:
//
//   1. `isDefault: true` on the `groups` document is the authoritative marker, and a UNIQUE
//      PARTIAL INDEX on it (see indexPlan.js) makes the database itself refuse a second
//      flagged row.
//   2. `resolveDefaultGroup()` prefers the flagged row and otherwise adopts the OLDEST row
//      whose name matches the canonical name - so a legacy database (which predates the
//      flag) works with no migration, and the choice is deterministic.
//   3. EVERY consumer (public group shape, meeting service) compares against the SAME
//      resolved id, so the UI can never advertise a meeting for a group the server rejects.
export const DEFAULT_GROUP_NAME = "Global Dialogue";

// The controlled refusal used by every meeting operation.
export const DEFAULT_GROUP_ONLY_MESSAGE =
  "Video meetings are only enabled for the Global Dialogue group.";

// Canonical comparison: case- and whitespace-insensitive, used everywhere.
export const isCanonicalDefaultName = (name) =>
  String(name ?? "").trim().toLowerCase() === DEFAULT_GROUP_NAME.toLowerCase();

// Escape the canonical name for use in a regular expression (it contains no metacharacters
// today, but a future rename must not silently turn into a wildcard match).
const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Is THIS document the default group? A row qualifies when it carries the flag OR (legacy
// data written before the flag existed) carries the canonical name.
export const isDefaultGroupDoc = (group) =>
  Boolean(group) &&
  (group.isDefault === true || isCanonicalDefaultName(group.name));

// Authoritative resolution. `isDefault: true` wins; the canonical name is the fallback.
// `createdAt: 1` (then `_id`) keeps the answer stable when several rows share the name.
export const resolveDefaultGroup = async (db) => {
  const groups = db.collection("groups");
  const flagged = await groups.findOne({ isDefault: true });
  if (flagged) return flagged;
  return groups.findOne(
    { name: { $regex: `^\\s*${escapeRegex(DEFAULT_GROUP_NAME)}\\s*$`, $options: "i" } },
    { sort: { createdAt: 1, _id: 1 } }
  );
};

// The id every meeting operation compares against. "" when no default group exists yet.
export const resolveDefaultGroupId = async (db) => {
  const group = await resolveDefaultGroup(db);
  return group ? String(group._id) : "";
};
