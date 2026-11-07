// REAL Redis + MongoDB integration suite for the shared translation queue.
//
// STATUS: BLOCKED — requires infrastructure that is NOT available here:
//   * a running Redis server (redis://...)
//   * a MongoDB instance reachable from the test host
//   * the queue packages installed (bullmq, ioredis)
//
// The mocked suites do NOT prove distributed guarantees. THIS file is the only
// place that exercises real BullMQ workers, the real Redis limiter/leases/
// emitter, and real MongoDB guarded updates (ideally across processes). It is
// opt-in and NEVER touches production data (writes only to QUEUE_TEST_DB):
//
//   QUEUE_INTEGRATION=1 REDIS_URL=redis://localhost:6379 \
//   MONGODB_URI=mongodb://localhost:27017 QUEUE_TEST_DB=gd_queue_it \
//   node audit/queue/integration/redis-mongo.integration.mjs
import assert from "node:assert/strict";

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"} - ${name}`);
  cond ? pass++ : fail++;
};

if (process.env.QUEUE_INTEGRATION !== "1") {
  console.log("BLOCKED - real Redis/MongoDB integration suite NOT run.");
  console.log("Requires QUEUE_INTEGRATION=1 + REDIS_URL + MONGODB_URI + packages.");
  console.log("Mocked tests do NOT prove distributed guarantees.");
  process.exit(0);
}

const REDIS_URL = process.env.REDIS_URL;
const MONGO_URI = process.env.MONGODB_URI;
const TEST_DB = process.env.QUEUE_TEST_DB || "gd_queue_it";
assert.ok(REDIS_URL && MONGO_URI, "REDIS_URL and MONGODB_URI are required");

// Isolated queue namespace so this suite never collides with real work.
const tag = Math.random().toString(36).slice(2, 8);
process.env.TRANSLATION_QUEUE = "1";
process.env.QUEUE_PREFIX = `itq${tag}`;
process.env.DB_NAME = TEST_DB;
process.env.QUEUE_GLOBAL_CONCURRENCY = "2";
process.env.QUEUE_MAX_ATTEMPTS = "2";

const { MongoClient } = await import("mongodb");
const IORedis = (await import("ioredis")).default;
const { Queue, Worker } = await import("bullmq");

const { getDB: connectTestDB } = await import("../../../src/lib/server/db.js");
const { createIntent, getIntent, JOB_KIND, INTENT } = await import(
  "../../../src/lib/queue/intents.js"
);
const { dispatchOnce } = await import(
  "../../../src/lib/queue/dispatcher-core.js"
);
const { getQueue } = await import("../../../src/lib/queue/queues.js");
const { startWorker } = await import("../../../src/lib/queue/worker.js");
const { createLiveService } = await import(
  "../../../src/lib/server/live.js"
);
const { setProviderPause, providerPauseRemainingMs } = await import(
  "../../../src/lib/queue/ratelimit.js"
);
const { acquireSessionLease, releaseSessionLease } = await import(
  "../../../src/lib/queue/leases.js"
);

// NO real provider calls: a deterministic fake injects latency + concurrency
// tracking. This proves PIPELINE/distributed behaviour, not translation quality.
let inFlight = 0;
let maxInFlight = 0;
const fakeTranslate = async (text) => {
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  await new Promise((r) => setTimeout(r, 60));
  inFlight--;
  return `T:${text}`;
};

const redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
const client = new MongoClient(MONGO_URI);
const messages = new Map();
const getDB = async () => {
  if (messages.has("db")) return messages.get("db");
  await client.connect();
  const db = client.db(TEST_DB);
  messages.set("db", db);
  return db;
};

const waitFor = async (fn, ms = 15000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
};

const main = async () => {
  const db = await getDB();
  await db.collection("messages").deleteMany({});
  await db.collection("translation_intents").deleteMany({});

  const queue = await getQueue();
  const workerA = await startWorker({ getDB, translateText: fakeTranslate, createLiveService });
  const workerB = await startWorker({ getDB, translateText: fakeTranslate, createLiveService });

  // 1. TEXT end-to-end through real BullMQ workers (fake provider, no external calls).
  const ids = [];
  for (let k = 0; k < 6; k++) {
    const ins = await db.collection("messages").insertOne({
      textMessage: {
        originalText: `m${k}`,
        senderLanguage: "en",
        receiverLanguage: "bn",
        translationStatus: "pending",
      },
      createdAt: new Date(),
    });
    ids.push(ins.insertedId);
    await createIntent(db, { kind: JOB_KIND.TEXT, messageId: ins.insertedId, forState: "text" });
  }
  await dispatchOnce({ db, queue, limit: 50 });
  const allDone = await waitFor(async () => {
    const c = await db.collection("translation_intents").countDocuments({ status: INTENT.DONE });
    return c >= 6;
  });
  const docs = await db.collection("messages").find({ _id: { $in: ids } }).toArray();
  ok(
    "I1 all 6 text messages translated end-to-end",
    allDone &&
      docs.length === 6 &&
      docs.every(
        (d) =>
          d.textMessage.translationStatus === "done" &&
          String(d.textMessage.translatedText).startsWith("T:")
      )
  );

  // 2. Queue-GLOBAL concurrency is honoured across TWO workers.
  ok("I2 shared concurrency ceiling respected (<= 2)", maxInFlight <= 2 && maxInFlight >= 1);

  // 3. Duplicate dispatch with the same job ID cannot duplicate work.
  const dupIns = await db.collection("messages").insertOne({
    textMessage: {
      originalText: "dup",
      senderLanguage: "en",
      receiverLanguage: "bn",
      translationStatus: "pending",
    },
    createdAt: new Date(),
  });
  const dup = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: dupIns.insertedId, forState: "text" });
  await dispatchOnce({ db, queue, limit: 50 });
  await dispatchOnce({ db, queue, limit: 50 }); // same jobId -> BullMQ dedupes
  const dupDone = await waitFor(async () => {
    const intent = await getIntent(db, dup._id);
    return intent && intent.status === INTENT.DONE;
  });
  const dupDoc = await db.collection("messages").findOne({ _id: dupIns.insertedId });
  const dupIntents = await db
    .collection("translation_intents")
    .countDocuments({ messageId: dupIns.insertedId });
  ok(
    "I3 duplicate dispatch produces exactly one result",
    dupDone && dupIntents === 1 && dupDoc.textMessage.translatedText === "T:dup"
  );

  // 4. Provider Retry-After pause is extend-only on real Redis.
  await setProviderPause(redis, { retryAfterMs: 3000 });
  const before = await providerPauseRemainingMs(redis);
  const shorter = await setProviderPause(redis, { retryAfterMs: 500 });
  const after = await providerPauseRemainingMs(redis);
  ok("I4 real-Redis pause is extend-only", before > 0 && shorter === false && after >= before - 800);

  // 5. Session lease mutual exclusion on real Redis.
  const sessionId = `it-${tag}`;
  const l1 = await acquireSessionLease(redis, { sessionId, owner: "A", ttlMs: 2000 });
  const l2 = await acquireSessionLease(redis, { sessionId, owner: "B", ttlMs: 2000 });
  await releaseSessionLease(redis, { sessionId, owner: "A" });
  ok("I5 real-Redis session lease is exclusive", l1.acquired && l2.acquired === false);

  // Cleanup: only the isolated test namespace is touched.
  await workerA.close();
  await workerB.close();
  await queue.close();
  const keys = await redis.keys(`itq${tag}*`);
  if (keys.length) await redis.del(keys);
  await db.dropDatabase();
  await client.close();
  await redis.quit();

  console.log(`SUMMARY integration: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error("integration error:", error.message);
  process.exit(1);
});

