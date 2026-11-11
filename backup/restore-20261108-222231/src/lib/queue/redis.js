// Shared Redis connection (lazily created). Credentials are never logged.
import { queueConfig } from "./config.js";

let conn = null;

export async function getRedis() {
  const { redisUrl } = queueConfig();
  if (!redisUrl) {
    throw new Error("REDIS_URL is not configured (required when TRANSLATION_QUEUE=1).");
  }
  if (conn) return conn;
  const { default: IORedis } = await import("ioredis");
  // maxRetriesPerRequest: null is required by BullMQ.
  conn = new IORedis(redisUrl, { maxRetriesPerRequest: null });
  conn.on("error", () => {
    // Swallow details on purpose; never log connection strings or credentials.
  });
  return conn;
}
