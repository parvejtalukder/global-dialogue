// Pure client helpers for group actions. Kept framework-free so the action logic
// is unit-testable WITHOUT a DOM/React renderer (this repo has none). useGroups
// and the group UI consume these so the behaviour under test is the real one.

// Which group id should a "Request to join" action target? The CLICKED group
// ALWAYS wins; a currently selected id is only a fallback. Discovery cards pass
// their own group, so requesting never depends on selectedGroupId.
export const resolveGroupId = (group, selectedId) =>
  String((group && group._id) || selectedId || "");

// May the user OPEN (enter) a group? Active members and system admins may.
export const canOpenGroup = ({ membership, isSystemAdmin } = {}) =>
  Boolean(membership) || Boolean(isSystemAdmin);

// In-flight request registry. beginRequest returns the NEXT list, or null when a
// request for that group is already in flight (so duplicates are not sent).
export const beginRequest = (inFlight, id) =>
  id && !inFlight.includes(id) ? [...inFlight, id] : null;
export const endRequest = (inFlight, id) => inFlight.filter((x) => x !== id);

// Optimistic discovery update: mark the card Pending immediately after a
// successful request (idempotent — a second call changes nothing).
export const applyJoinRequested = (groups, id) =>
  groups.map((g) =>
    String(g._id) === String(id) ? { ...g, joinRequestStatus: "pending" } : g
  );

// Human-readable cooldown for a rate-limited action. The server reports the remaining
// window in ms; it is rounded UP so the user is never told "0s". Returns "" when the
// answer carries no timing (the caller then falls back to the server's own message), so
// a plain 429 never produces a made-up countdown.
export const rateLimitNotice = ({ retryAfterMs, action = "requests" } = {}) => {
  const ms = Number(retryAfterMs);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return `Too many ${action}. Try again in ${Math.ceil(ms / 1000)}s.`;
};
