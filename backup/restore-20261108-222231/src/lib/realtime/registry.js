// Per-instance socket registry. Pure/in-memory so it is unit-testable and can
// back BOTH the Socket.IO server and the raw-WebSocket endpoint. Each registered
// socket carries an `emit(event, payload)` function, so delivery is transport
// agnostic (Socket.IO emit OR WebSocket send).
export const createRegistry = () => {
  const sockets = new Map(); // id -> { id, userId, rooms:Set<string>, emit }
  const roomIndex = new Map(); // room -> Set<id>

  const indexAdd = (room, id) => {
    if (!roomIndex.has(room)) roomIndex.set(room, new Set());
    roomIndex.get(room).add(id);
  };
  const indexRemove = (room, id) => {
    const set = roomIndex.get(room);
    if (!set) return;
    set.delete(id);
    if (set.size === 0) roomIndex.delete(room);
  };

  const add = ({ id, userId, emit }) => {
    sockets.set(id, { id, userId: String(userId), rooms: new Set(), emit });
    return sockets.get(id);
  };

  const remove = (id) => {
    const entry = sockets.get(id);
    if (!entry) return false;
    for (const room of entry.rooms) indexRemove(room, id);
    sockets.delete(id);
    return true;
  };

  const isRoomMember = (id, room) => sockets.get(id)?.rooms.has(room) ?? false;

  const join = (id, room) => {
    const entry = sockets.get(id);
    if (!entry || entry.rooms.has(room)) return false;
    entry.rooms.add(room);
    indexAdd(room, id);
    return true;
  };

  const leave = (id, room) => {
    const entry = sockets.get(id);
    if (!entry || !entry.rooms.has(room)) return false;
    entry.rooms.delete(room);
    indexRemove(room, id);
    return true;
  };

  // Unique socket ids currently in ANY of the given rooms.
  const socketsIn = (rooms) => {
    const list = Array.isArray(rooms) ? rooms : [rooms];
    const ids = new Set();
    for (const room of list) {
      const set = roomIndex.get(room);
      if (set) for (const id of set) ids.add(id);
    }
    return [...ids];
  };

  const socketsOfUser = (userId) =>
    [...sockets.values()].filter((s) => s.userId === String(userId)).map((s) => s.id);

  // Make every socket of `userId` leave `room` (used on removal/revocation).
  const revokeRoomForUser = (userId, room) => {
    const affected = [];
    for (const id of socketsOfUser(userId)) {
      if (leave(id, room)) affected.push(id);
    }
    return affected;
  };

  const size = () => sockets.size;

  // Every socket currently in `fromRoom` leaves `otherRoom` (revocation fan-out,
  // mirrors Socket.IO's `io.in(fromRoom).socketsLeave(otherRoom)`).
  const leaveRoom = (fromRoom, otherRoom) => {
    const affected = [];
    for (const id of socketsIn([fromRoom])) {
      if (leave(id, otherRoom)) affected.push(id);
    }
    return affected;
  };

  // Transport-agnostic delivery to ONE socket (Socket.IO emit OR WebSocket send).
  const deliver = (id, event, payload) => {
    const entry = sockets.get(id);
    if (!entry?.emit) return false;
    try {
      entry.emit(event, payload);
      return true;
    } catch {
      return false;
    }
  };

  return { add, remove, join, leave, leaveRoom, socketsIn, socketsOfUser, revokeRoomForUser, isRoomMember, deliver, size };
};
