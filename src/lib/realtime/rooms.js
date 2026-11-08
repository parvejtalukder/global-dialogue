// Room naming + authorization decisions shared by the local Socket.IO server
// (server.mjs) and the raw-WebSocket realtime endpoint (Vercel). Pure + testable.
export const userRoom = (userId) => `user:${String(userId)}`;
export const groupRoom = (groupId) => `group:${String(groupId)}`;

// A DM is delivered to EXACTLY its two participants (deduplicated).
export const participantRooms = ({ senderId, receiverId } = {}) =>
  [...new Set([userRoom(senderId), userRoom(receiverId)])];

// Who may subscribe to a group room? An ACTIVE member OR a system admin.
// Ordinary nonmembers are refused (server-authoritative; the client never asserts
// its own membership).
export const canJoinGroupRoom = ({ membership, isSystemAdmin } = {}) =>
  Boolean(membership) || Boolean(isSystemAdmin);

// Removal/revocation result: should the socket also be dropped from the group?
export const shouldDropOnMembershipChange = ({ membership, userId, actorId }) =>
  membership === null && String(userId) === String(actorId);
