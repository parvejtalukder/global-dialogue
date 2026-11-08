// Bounded DM catch-up used after a (re)connect. Participant-only: the caller must
// be the sender OR the receiver. Never unbounded; paginated with a monotonic
// (updatedAt, _id) cursor so a page boundary cannot lose an update.

export const MAX_CATCHUP = 100;

// Cursor filter. With a cursor: strictly-newer updatedAt, plus the same-timestamp
// tie-breaker on _id. Without one: everything (bounded by `limit`).
export const buildCatchupFilter = ({ userId, since, sinceId } = {}) => {
  const participant = { $or: [{ senderId: userId }, { receiverId: userId }] };
  if (!since) {
    return { ...participant, updatedAt: { $gt: new Date(0) } };
  }
  const at = new Date(since);
  if (sinceId) {
    return {
      ...participant,
      $and: [
        { updatedAt: { $gte: at } },
        {
          $or: [
            { updatedAt: { $gt: at } },
            { updatedAt: at, _id: { $gt: sinceId } },
          ],
        },
      ],
    };
  }
  return { ...participant, updatedAt: { $gt: at } };
};

export const listMissedMessages = async ({ db, userId, since, sinceId, limit = 50, collection = "messages" }) => {
  const n = Math.max(1, Math.min(Number(limit) || 50, MAX_CATCHUP));
  const rows = await db
    .collection(collection)
    .find(buildCatchupFilter({ userId, since, sinceId }))
    .sort({ updatedAt: 1, _id: 1 })
    .limit(n)
    .toArray();
  return { rows, limit: n };
};

// Public shape for the client (ids as strings; no internal fields added).
export const publicCatchupMessage = (row) => ({
  ...row,
  _id: String(row._id),
  senderId: row.senderId != null ? String(row.senderId) : row.senderId,
  receiverId: row.receiverId != null ? String(row.receiverId) : row.receiverId,
});
