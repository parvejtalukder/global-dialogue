// Socket.IO server (local dev / custom server) OR a bus-backed facade on Vercel.
//
// server.mjs creates the real Socket.IO server and shares it through the Node
// global. On Vercel there is NO long-lived Socket.IO server (a connection is
// pinned to one function instance and Next.js exposes no upgrade API for it), so
// getIO() returns a small LAZY facade over the transport-agnostic realtime bus.
// Its `emit` awaits publisher readiness, so:
//   - importing this module never opens an infrastructure connection (Next imports
//     route modules during `next build`), and
//   - an emitting route can `await` the result and REPORT real delivery state.
import { getRealtimeBus } from "../realtime/bus.js";
import { ensureRealtime } from "./realtimeInit.js";

const IO_KEY = "__kkiSmartConnectsIO";

export const setIO = (io) => {
  globalThis[IO_KEY] = io;
};

// Socket.IO-compatible facade over the realtime bus (lazy readiness).
export const createBusFacade = () => ({
  to: (rooms) => ({
    // AWAITS publisher readiness, then returns the real delivery result.
    emit: async (event, payload) => {
      const bus = await ensureRealtime();
      return bus.publishWithStatus({ event, payload, rooms });
    },
  }),
  in: (room) => ({
    // Mirror Socket.IO's `io.in(room).socketsLeave(otherRoom)`.
    socketsLeave: (otherRoom) => {
      const bus = getRealtimeBus();
      return bus ? bus.registry.leaveRoom(room, otherRoom) : [];
    },
  }),
  revokeUserFromGroup: (userId, groupId) => {
    const bus = getRealtimeBus();
    return bus ? bus.revokeRoomForUser(String(userId), `group:${groupId}`) : [];
  },
});

// Normalize a delivery result so routes report ACCURATE state for both transports.
// We can prove PERSISTENCE (the document was written) and whether the PUBLISH was
// accepted; we can NOT prove receiver acknowledgement.
export const describeDelivery = (emitResult) => {
  if (emitResult && typeof emitResult === "object" && "crossInstance" in emitResult) {
    return {
      transport: "bus",
      persisted: true,
      publishAccepted: emitResult.delivered > 0,
      crossInstance: Boolean(emitResult.crossInstance),
      receiverAck: false,
    };
  }
  return {
    transport: "socketio",
    persisted: true,
    publishAccepted: Boolean(emitResult),
    // Socket.IO fan-out beyond this instance requires the Redis adapter.
    crossInstance: Boolean(process.env.SOCKET_REDIS === "1" && process.env.REDIS_URL),
    receiverAck: false,
  };
};

export const getIO = () => {
  const io = globalThis[IO_KEY];
  if (io) return io;
  // Lazy facade: no connection is opened merely by importing or calling getIO().
  return createBusFacade();
};
