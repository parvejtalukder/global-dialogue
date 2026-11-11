// REAL Redis + MongoDB integration suite for the shared translation queue.
//
// STATUS: BLOCKED — needs infrastructure NOT available here: a running Redis
// server, a reachable MongoDB, and the queue packages (bullmq, ioredis).
//
// The mocked suites prove LOGIC only. THIS file exercises real BullMQ workers in
// SEPARATE OS PROCESSES, the real Redis limiter/leases/pause, and real MongoDB
// guarded writes. It uses a FAKE provider and only ever writes to an isolated
// test DB / keyspace. Run:
//
//   QUEUE_INTEGRATION=1 REDIS_URL=redis://localhost:6379 \
//   MONGODB_URI=mongodb://localhost:27017 QUEUE_TEST_DB=gd_queue_it \
//   node audit/queue/integration/redis-mongo.integration.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  console.log(`${cond ? "PASS" : "FAIL"} - ${name}`);
  cond ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 20000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return true;
    await sleep(150);
  }
  return false;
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

const tag = Math.random().toString(36).slice(2, 8);
const PREFIX = `itq${tag}`;
process.env.TRANSLATION_QUEUE = "1";
process.env.QUEUE_PREFIX = PREFIX;
process.env.DB_NAME = TEST_DB;
process.env.QUEUE_GLOBAL_CONCURRENCY = process.env.QUEUE_GLOBAL_CONCURRENCY || "2";
process.env.QUEUE_MAX_ATTEMPTS = "2";
process.env.QUEUE_RESERVED_FOR_TEXT = "1";

const { MongoClient } = await import("mongodb");
const IORedis = (await import("ioredis")).default;
const { Queue } = await import("bullmq");

const { createIntent, getIntent, JOB_KIND, INTENT } = await import(
  "../../../src/lib/queue/intents.js"
);
const { dispatchOnce, reconcileDispatched } = await import(
  "../../../src/lib/queue/dispatcher-core.js"
);
const { getQueue } = await import("../../../src/lib/queue/queues.js");
const { setProviderPause, providerPauseRemainingMs } = await import(
  "../../../src/lib/queue/ratelimit.js"
);
const { acquireSessionLease, releaseSessionLease } = await import(
  "../../../src/lib/queue/leases.js"
);

const redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: null });
const client = new MongoClient(MONGO_URI);
let cachedDb = null;
const getDB = async () => {
  if (cachedDb) return cachedDb;
  await client.connect();
  cachedDb = client.db(TEST_DB);
  return cachedDb;
};

const childPath = fileURLToPath(new URL("./child-worker.mjs", import.meta.url));
const children = [];
const spawnChild = (mode) => {
  const child = spawn(process.execPath, [childPath], {
    env: {
      ...process.env,
      REDIS_URL,
      MONGODB_URI: MONGO_URI,
      DB_NAME: TEST_DB,
      TRANSLATION_QUEUE: "1",
      QUEUE_PREFIX: PREFIX,
      QUEUE_GLOBAL_CONCURRENCY: process.env.QUEUE_GLOBAL_CONCURRENCY,
      CHILD_MODE: mode,
      CHILD_TAG: tag,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => process.stdout.write(`[child ${child.pid}] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[child ${child.pid}] ${d}`));
  children.push(child);
  return child;
};
const waitForReady = (child, ms = 20000) =>
  new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        resolve(false);
      }
    }, ms);
    child.stdout.on("data", (d) => {
      if (!done && String(d).includes("CHILD_READY")) {
        done = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
  });

const events = async () => redis.lrange(`${PREFIX}:events`, 0, -1);
const distinctWorkerPids = async () =>
  new Set((await events()).map((e) => String(e).split(":")[1])).size;
const maxConcurrency = async () => {
  const list = (await events())
    .map((e) => {
      const [kind, pid, t] = String(e).split(":");
      return { kind, pid, t: Number(t) };
    })
    .sort((a, b) => a.t - b.t);
  let cur = 0;
  let max = 0;
  for (const e of list) {
    if (e.kind === "start") {
      cur += 1;
      max = Math.max(max, cur);
    } else {
      cur -= 1;
    }
  }
  return max;
};

const insertPendingText = async (db, text = "hello") =>
  (
    await db.collection("messages").insertOne({
      textMessage: {
        originalText: text,
        senderLanguage: "en",
        receiverLanguage: "bn",
        translationStatus: "pending",
      },
      createdAt: new Date(),
    })
  ).insertedId;

const main = async () => {
  const db = await getDB();
  await db.collection("messages").deleteMany({});
  await db.collection("translation_intents").deleteMany({});
  await redis.del(`${PREFIX}:events`);

  const queue = await getQueue();

  // 1. MULTIPLE worker PROCESSES translate a batch (jobs distributed across pids).
  const w1 = spawnChild("normal");
  const w2 = spawnChild("normal");
  ok("I1a two worker processes ready", (await waitForReady(w1)) && (await waitForReady(w2)));

  const ids = [];
  for (let k = 0; k < 8; k++) {
    const id = await insertPendingText(db, `m${k}`);
    ids.push(id);
    await createIntent(db, { kind: JOB_KIND.TEXT, messageId: id, forState: "text" });
  }
  await dispatchOnce({ db, queue, limit: 50 });
  const allDone = await waitFor(async () => {
    const c = await db.collection("translation_intents").countDocuments({ status: INTENT.DONE });
    return c >= 8;
  });
  const docs = await db.collection("messages").find({ _id: { $in: ids } }).toArray();
  ok(
    "I1b all 8 translated across worker processes",
    allDone && docs.length === 8 && docs.every((d) => String(d.textMessage.translatedText).startsWith("T:"))
  );
  ok("I1c work was spread across >1 process", (await distinctWorkerPids()) >= 2);
  ok("I1d queue-GLOBAL concurrency respected", (await maxConcurrency()) <= 2);

  // 2. Duplicate delivery: same job ID twice produces exactly one result.
  const dupId = await insertPendingText(db, "dup");
  const dup = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: dupId, forState: "text" });
  await dispatchOnce({ db, queue, limit: 50 });
  await dispatchOnce({ db, queue, limit: 50 }); // deduped by jobId
  const dupDone = await waitFor(async () => {
    const it = await getIntent(db, dup._id);
    return it && it.status === INTENT.DONE;
  });
  const dupDoc = await db.collection("messages").findOne({ _id: dupId });
  const dupCount = await db.collection("translation_intents").countDocuments({ messageId: dupId });
  ok(
    "I2 duplicate delivery yields one result",
    dupDone && dupCount === 1 && dupDoc.textMessage.translatedText === "T:dup"
  );

  // 3. Enqueue FAILURE (dead Redis) leaves the intent pending; a later pass recovers.
  const failId = await insertPendingText(db, "fail");
  const failIntent = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: failId, forState: "text" });
  const deadRedis = new IORedis("redis://127.0.0.1:6399", {
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    lazyConnect: true,
  });
  deadRedis.on("error", () => {});
  const deadQueue = new Queue(process.env.QUEUE_PREFIX || PREFIX, { connection: deadRedis });
  await dispatchOnce({ db, queue: deadQueue, limit: 5 }).catch(() => {});
  const stillPending = (await getIntent(db, failIntent._id)).status === INTENT.PENDING;
  await dispatchOnce({ db, queue, limit: 5 });
  const recovered = await waitFor(async () => (await getIntent(db, failIntent._id)).status === INTENT.DONE);
  ok("I3 enqueue failure is recoverable (durable outbox)", stillPending && recovered);
  await deadQueue.close().catch(() => {});
  await deadRedis.quit().catch(() => {});


  // 4. Session lease EXPIRES (real Redis TTL) and is then re-acquirable.
  const sessionId = `it-${tag}`;
  const l1 = await acquireSessionLease(redis, { sessionId, owner: "A", ttlMs: 400 });
  const busy = await acquireSessionLease(redis, { sessionId, owner: "B", ttlMs: 400 });
  await sleep(800);
  const reacquired = await acquireSessionLease(redis, { sessionId, owner: "C", ttlMs: 400 });
  ok(
    "I4 lease is exclusive, then expires and is re-acquirable",
    l1.acquired && busy.acquired === false && reacquired.acquired === true
  );
  await releaseSessionLease(redis, { sessionId, owner: "C" });

  // 5. Provider Retry-After pause is extend-only on real Redis.
  await setProviderPause(redis, { retryAfterMs: 3000 });
  const before = await providerPauseRemainingMs(redis);
  const shorter = await setProviderPause(redis, { retryAfterMs: 500 });
  const afterPause = await providerPauseRemainingMs(redis);
  ok("I5 real-Redis pause is extend-only", before > 0 && shorter === false && afterPause >= before - 800);

  // 6. CRASH recovery: a worker dies mid-job; the job is re-delivered and completes.
  const crashId = await insertPendingText(db, "crash");
  const crashIntent = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: crashId, forState: "text" });
  const crashChild = spawnChild("crash");
  await waitForReady(crashChild);
  await dispatchOnce({ db, queue, limit: 5 });
  await new Promise((resolve) => crashChild.on("exit", resolve));
  // Reconcile stuck intents against the ACTUAL job state (never left dispatched).
  await reconcileDispatched({ db, queue, stallMs: 0, now: () => new Date(Date.now() + 60000) });
  const goodChild = spawnChild("normal");
  await waitForReady(goodChild);
  const crashDone = await waitFor(
    async () => (await getIntent(db, crashIntent._id)).status === INTENT.DONE,
    30000
  );
  ok("I6 crashed worker's job recovers and completes", crashDone);

  // Cleanup: only the isolated test namespace is touched.
  for (const child of children) child.kill("SIGKILL");
  await queue.close();
  const keys = await redis.keys(`${PREFIX}*`);
  if (keys.length) await redis.del(keys);
  await db.dropDatabase();
  await client.close();
  await redis.quit();

  console.log(`SUMMARY integration: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main().catch((error) => {
  console.error("integration error:", error.message);
  for (const child of children) child.kill("SIGKILL");
  process.exit(1);
});

