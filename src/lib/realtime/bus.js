// Transport-agnostic realtime delivery bus.
//
// - LOCAL delivery always uses the per-instance registry.
// - CROSS-INSTANCE delivery is OPT-IN: when a publisher is provided (Redis
//   Pub/Sub, the currently selected infrastructure) an event is also published to
//   a channel so OTHER instances deliver it to THEIR local sockets. Messages
//   received from the bus are delivered locally ONLY (never re-published).
//
// Redis is NOT required locally: with no publisher the bus is a pure in-process
// fan-out (identical behaviour to a single-instance Socket.IO server).
import { createRegistry } from "./registry.js";

export const REALTIME_CHANNEL = "kki:realtime";
// Control event: every instance must drop a user from a room (member removal).
export const REVOKE_EVENT = "__revoke_room";

export const createRealtimeBus = ({ registry = createRegistry(), publisher = null, channel = REALTIME_CHANNEL, logger = console } = {}) => {
  let pub = publisher;
  let redisClient = null;
  // Cross-instance publisher may be attached AFTER construction (Redis connects
  // asynchronously); until then the bus is a pure in-process fan-out.
  const setPublisher = (next) => {
    pub = next;
  };
  // Raw Redis client (used by the shared group limiter) — never required.
  const setRedisClient = (client) => {
    redisClient = client;
  };
  const getRedisClient = () => redisClient;
  const isCrossInstance = () => Boolean(pub);
  const deliverLocal = ({ event, payload, rooms }) => {
    const ids = registry.socketsIn(rooms);
    let delivered = 0;
    for (const id of ids) {
      registry.deliver?.(id, event, payload);
      delivered += 1;
    }
    return delivered;
  };

  // Local delivery plus (optional) cross-instance publish.
  const publish = async ({ event, payload, rooms }) => {
    const list = Array.isArray(rooms) ? rooms : [rooms];
    const delivered = deliverLocal({ event, payload, rooms: list });
    if (pub) {
      try {
        await pub.publish(channel, JSON.stringify({ event, payload, rooms: list }));
      } catch (error) {
        logger?.error?.("realtime publish failed:", error?.code || "publish_error");
      }
    }
    return delivered;
  };

  // Handle a message that arrived from ANOTHER instance: local delivery only.
  const receive = (raw) => {
    let msg;
    try {
      msg = typeof raw === "string" ? JSON.parse(raw) : raw;
    } catch {
      return 0;
    }
    if (!msg || !msg.event) return 0;
    // Revocation is a CONTROL message: drop the user's sockets from the room on
    // THIS instance (no payload delivery).
    if (msg.event === REVOKE_EVENT) {
      registry.revokeRoomForUser(String(msg.payload?.userId), String(msg.payload?.room));
      return 0;
    }
    return deliverLocal({ event: msg.event, payload: msg.payload, rooms: msg.rooms || [] });
  };

  const revokeRoomForUser = (userId, room) => registry.revokeRoomForUser(userId, room);

  // Member removal/revocation: drop the user's sockets from the room HERE and
  // (optionally) tell every OTHER instance to do the same.
  const publishRevoke = async (userId, room) => {
    const affected = registry.revokeRoomForUser(String(userId), room);
    if (pub) {
      try {
        await pub.publish(channel, JSON.stringify({ event: REVOKE_EVENT, payload: { userId: String(userId), room } }));
      } catch (error) {
        logger?.error?.("realtime revoke publish failed:", error?.code || "publish_error");
      }
    }
    return affected;
  };

  // Accurate delivery result: a caller can REPORT what actually happened instead
  // of silently succeeding.
  const publishWithStatus = async ({ event, payload, rooms }) => {
    const delivered = await publish({ event, payload, rooms });
    return { delivered, crossInstance: isCrossInstance() };
  };

  // Subscription state (only connection-serving instances subscribe).
  let subscribed = false;
  const markSubscribed = () => {
    subscribed = true;
  };
  const isSubscribed = () => subscribed;

  return {
    registry,
    publish,
    publishWithStatus,
    receive,
    revokeRoomForUser,
    publishRevoke,
    setPublisher,
    setRedisClient,
    getRedisClient,
    isCrossInstance,
    markSubscribed,
    subscribed: isSubscribed,
    channel,
  };
};

// Module-level singleton used by the getIO() facade in server/socket.js. A route
// handler on Vercel has no Socket.IO server, so getIO() falls back to this bus.
let activeBus = null;
export const setRealtimeBus = (bus) => {
  activeBus = bus;
};
export const getRealtimeBus = () => activeBus;
