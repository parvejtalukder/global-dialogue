// Translation worker process.
// Start:  node --env-file=.env scripts/worker.mjs
import { getDB, closeDB } from "../src/lib/server/db.js";
import { translateText } from "../src/lib/server/translate.js";
import { createLiveService } from "../src/lib/server/live.js";
import { startWorker } from "../src/lib/queue/worker.js";

const main = async () => {
  const worker = await startWorker({ getDB, translateText, createLiveService });

  const shutdown = async (signal) => {
    console.log(`[worker] ${signal} received; draining then exiting.`);
    try {
      // Bounded: BullMQ waits for in-flight jobs; we then close the DB.
      await worker.close();
      await closeDB();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  console.log("[worker] started");
};

main().catch((error) => {
  console.error("[worker] fatal:", error.message);
  process.exit(1);
});
