// Durable-intent dispatcher process.
// Start:  node --env-file=.env scripts/dispatcher.mjs
import { getDB, closeDB } from "../src/lib/server/db.js";
import { startDispatcher } from "../src/lib/queue/dispatcher.js";

const intervalMs = Number(process.env.QUEUE_DISPATCH_INTERVAL_MS || 2000);
const dispatcher = startDispatcher({ getDB, intervalMs });
console.log(`[dispatcher] started (interval=${intervalMs}ms)`);

const shutdown = async (signal) => {
  console.log(`[dispatcher] ${signal} received; stopping.`);
  dispatcher.stop();
  await closeDB();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
