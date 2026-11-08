// Authoritative role helpers.
//
// The system-admin role lives ONLY in the users collection (`user.role`). It is
// NEVER inferred from a client-supplied flag, cookie, header, or hardcoded
// email. Group membership/roles live in the groups collections (see groups.js).
export const SYSTEM_ADMIN_ROLE = "admin";
export const READER_ROLE = "reader";

export const isSystemAdmin = (user) =>
  Boolean(user) && user.role === SYSTEM_ADMIN_ROLE;

// Highest privilege first. Used only for *comparing* privileges; the source of
// truth is always the database record, never a request payload.
export const privilegeRank = ({ user, membership }) => {
  if (isSystemAdmin(user)) return 100;
  if (membership && membership.role === "groupAdmin") return 50;
  if (membership && membership.status === "active") return 10;
  return 0;
};

// Only a system admin may hand out group-admin privileges, and a group admin can
// never act on someone with equal-or-higher privilege.
export const canManageMember = ({ actorRank, targetRank }) => actorRank > targetRank;
export const canActAsGroupAdmin = ({ actorRank }) => actorRank >= 50;
