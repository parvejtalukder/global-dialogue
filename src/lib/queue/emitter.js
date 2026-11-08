// Worker-side delivery.
//
// TWO consumers may exist and they use DIFFERENT protocols:
//   1. Socket.IO rooms (local / custom-server deployments) — needs the
//      `@socket.io/redis-emitter` package (optional; not installed here).
//   2. The raw-WebSocket realtime bus channel (Vercel) — needs the wire format
//      defined in ../realtime/bus.js.
//
// A Socket.IO Redis emitter does NOT publish anything our bus understands, so we
// publish EXPLICITLY on the bus channel as well. Delivery state is REPORTED
// (never a silent success).
import { queueConfig } from "./config.js";
import { REALTIME_CHANNEL } from "../realtime/bus.js";
import { loadOptional } from "../optionalRequire.js";

const REDIS_SPEC = "redis";
const SOCKETIO_EMITTER_SPEC = "@socket.io/redis-emitter";

let publisher = null;
let socketioEmitter = null;
let initPromise = null;

const init = async () => {
  const cfg = queueConfig();
  if (!cfg.redisUrl) return { ok: false, reason: "no_redis_url" };
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const { createClient } = await loadOptional(REDIS_SPEC);
      const client = createClient({ url: cfg.redisUrl });
      await client.connect();
      publisher = client;
    } catch {
      publisher = null;
    }
    // Optional Socket.IO room delivery (only present if that package is installed).
    try {
      const { Emitter } = await loadOptional(SOCKETIO_EMITTER_SPEC);
      if (publisher) socketioEmitter = new Emitter(publisher, { key: cfg.prefix });
    } catch {
      socketioEmitter = null;
    }
    return { ok: Boolean(publisher) };
  })();

  return initPromise;
};

// Emit to authorized rooms. Returns the ACTUAL delivery state.
export const emitToRooms = async (rooms, event, payload) => {
  const ready = await init();
  if (!ready.ok) {
    return { delivered: false, bus: false, socketio: false, reason: ready.reason };
  }
  const list = Array.isArray(rooms) ? rooms : [rooms];

  let socketio = false;
  if (socketioEmitter) {
    try {
      socketioEmitter.to(list).emit(event, payload);
      socketio = true;
    } catch {
      socketio = false;
    }
  }

  let bus = false;
  try {
    await publisher.publish(REALTIME_CHANNEL, JSON.stringify({ event, payload, rooms: list }));
    bus = true;
  } catch {
    bus = false;
  }

  return { delivered: bus || socketio, bus, socketio };
};

export async function getEmitter() {
  await init();
  return socketioEmitter;
}
