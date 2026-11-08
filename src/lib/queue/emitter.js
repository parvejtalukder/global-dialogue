// Worker-side Socket.IO emitter via Redis. Lets a separate worker process publish
// to the authenticated user rooms served by the app's Socket.IO server. Kept
// separate from DB-backed delivery, which remains the durable fallback.
import { queueConfig } from "./config.js";

let emitter = null;

export async function getEmitter() {
  const cfg = queueConfig();
  if (!cfg.redisUrl) return null;
  if (emitter) return emitter;
  const redisSpecifier = "redis"; // optional dep: do not resolve at build time
  const { createClient } = await import(redisSpecifier);
  const emitterSpecifier = "@socket.io/redis-emitter";
  const { Emitter } = await import(emitterSpecifier);
  const publisher = createClient({ url: cfg.redisUrl });
  await publisher.connect();
  emitter = new Emitter(publisher, { key: cfg.prefix });
  return emitter;
}

// Emit to a set of authorized rooms, e.g. [`user:<senderId>`, `user:<receiverId>`].
export async function emitToRooms(rooms, event, payload) {
  const e = await getEmitter();
  if (!e) return false;
  e.to(rooms).emit(event, payload);
  return true;
}
