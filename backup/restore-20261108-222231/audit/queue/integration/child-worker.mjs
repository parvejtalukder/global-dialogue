// Worker PROCESS harness for the REAL integration suite (audit/queue/integration).
// Uses a FAKE translation provider only — never calls a real provider.
// Started by redis-mongo.integration.mjs, not by humans.
import Redis from "ioredis";
import { getDB, closeDB } from "../../../src/lib/server/db.js";
import { createLiveService } from "../../../src/lib/server/live.js";
import { startWorker } from "../../../src/lib/queue/worker.js";

const mode = process.env.CHILD_MODE || "normal";
const tag = process.env.CHILD_TAG || "it";
const redis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
const evKey = `itq${tag}:events`;

let processed = 0;

// Telemetry: record start/end so the parent can compute real cross-process
// concurrency. A "crash" child exits mid-job exactly once.
const fakeTranslate = async (text) => {
  await redis.lpush(evKey, `start:${process.pid}:${Date.now()}`);
  if (mode === "crash" && processed === 0) {
    process.exit(7); // hard crash while the job is active
  }
  await new Promise((r) => setTimeout(r, mode === "slow" ? 150 : 50));
  processed += 1;
  await redis.lpush(evKey, `end:${process.pid}:${Date.now()}`);
  return `T:${text}`;
};

const worker = await startWorker({
  getDB,
  translateText: fakeTranslate,
  createLiveService,
});

process.stdout.write(`CHILD_READY ${process.pid}\n`);

const shutdown = async () => {
  try {
    await worker.close();
  } finally {
    await closeDB();
    await redis.quit();
    process.exit(0);
  }
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
