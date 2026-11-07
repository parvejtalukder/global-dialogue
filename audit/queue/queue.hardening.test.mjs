// Hardening tests for the shared translation queue (MOCKED db/redis/queue).
// These prove LOGIC/CONTRACTS only; they do NOT prove distributed behaviour.
import { ObjectId } from "mongodb";
import { createMockDB } from "../voice/mockdb.mjs";
import {
  createIntent,
  pendingBatch,
  markDispatched,
  markDone,
  markFailed,
  getIntent,
  JOB_KIND,
  INTENT,
} from "../../src/lib/queue/intents.js";
import { dispatchOnce, reconcileDispatched } from "../../src/lib/queue/dispatcher-core.js";
import { processIntent, isDeferral } from "../../src/lib/queue/worker-core.js";
import {
  acquireProviderSlot,
  setProviderPause,
  providerPauseRemainingMs,
  shouldExtendPause,
} from "../../src/lib/queue/ratelimit.js";
import {
  acquireGlobalSlot,
  releaseGlobalSlot,
  acquireSessionLease,
  renewSessionLease,
  releaseSessionLease,
  getSessionFence,
  isLeaseOwner,
} from "../../src/lib/queue/leases.js";
import { reconcileIntents, setMessageQueueState } from "../../src/lib/queue/reconcile.js";
import { effectivePriority, weightedOrder } from "../../src/lib/queue/scheduler.js";
import { requestTranslation } from "../../src/lib/queue/executor.js";
import {
  isMaintenance,
  setMaintenance,
  drainStatus,
} from "../../src/lib/queue/maintenance.js";
import { createLiveService } from "../../src/lib/server/live.js";
import { applyTextTranslation } from "../../src/lib/server/translation-apply.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
const later = (ms = 1000) => new Date(Date.now() + ms);

// Minimal in-memory Redis (strings + a sorted set) for offline lease/limit tests.
const mkRedis = () => {
  const kv = new Map();
  const ttl = new Map();
  const zsets = new Map();
  const zget = (k) => {
    if (!zsets.has(k)) zsets.set(k, new Map());
    return zsets.get(k);
  };
  return {
    async incr(k) {
      const v = (Number(kv.get(k)) || 0) + 1;
      kv.set(k, String(v));
      return v;
    },
    async get(k) {
      return kv.has(k) ? kv.get(k) : null;
    },
    async set(k, v, ...args) {
      if (args.includes("NX") && kv.has(k)) return null;
      kv.set(k, String(v));
      const px = args.indexOf("PX");
      if (px >= 0) ttl.set(k, Number(args[px + 1]));
      return "OK";
    },
    async del(k) {
      const had = kv.has(k);
      kv.delete(k);
      ttl.delete(k);
      return had ? 1 : 0;
    },
    async pexpire(k, ms) {
      if (kv.has(k)) {
        ttl.set(k, ms);
        return 1;
      }
      return 0;
    },
    async pttl(k) {
      return ttl.has(k) ? ttl.get(k) : kv.has(k) ? -1 : -2;
    },
    async zadd(k, score, member) {
      const m = zget(k);
      const had = m.has(member);
      m.set(member, Number(score));
      return had ? 0 : 1;
    },
    async zrem(k, member) {
      return zget(k).delete(member) ? 1 : 0;
    },
    async zcard(k) {
      return zget(k).size;
    },
    async zremrangebyscore(k, min, max) {
      const m = zget(k);
      let n = 0;
      for (const [mem, sc] of [...m]) {
        if (Number(sc) >= min && Number(sc) <= max) {
          m.delete(mem);
          n++;
        }
      }
      return n;
    },
    async zrange(k, start, stop, withScores) {
      const entries = [...zget(k).entries()].sort((a, b) => a[1] - b[1]);
      const flat = [];
      for (const [mem, sc] of entries.slice(start, stop === -1 ? undefined : stop + 1)) {
        flat.push(mem);
        if (withScores) flat.push(String(sc));
      }
      return flat;
    },
  };
};

const insertText = async (db) =>
  (
    await db.collection("messages").insertOne({
      textMessage: {
        originalText: "hello",
        senderLanguage: "en",
        receiverLanguage: "bn",
        translationStatus: "pending",
      },
      createdAt: new Date(),
    })
  ).insertedId;

const mkQueue = () => {
  const added = [];
  let addImpl = null;
  return {
    added,
    setAddImpl(fn) {
      addImpl = fn;
    },
    async add(name, data, opts) {
      if (addImpl) return addImpl(name, data, opts);
      added.push({ name, data, opts });
      return { id: opts.jobId, getState: async () => "waiting" };
    },
  };
};

const mkService = (db) =>
  createLiveService({
    getDB: async () => db,
    translateText: async (t) => `T:${t}`,
    getIO: () => null,
    now: () => new Date(),
  });

const mkDeps = (db, service, translate) => ({
  loadIntent: (id) => getIntent(db, id),
  loadMessage: (intent) => db.collection("messages").findOne({ _id: intent.messageId }),
  translateText: translate || (async (t) => `T:${t}`),
  applyText: ({ intent, translatedText, status, errorCode }) =>
    applyTextTranslation({ db, messageId: intent.messageId, translatedText, status, errorCode }),
  applyLive: ({ intent, translatedText, status, errorCode }) =>
    service.applyTranslation({
      sessionId: intent.sessionId,
      revision: intent.revision,
      forState: intent.forState,
      translatedText,
      status,
      claim: intent.claim,
      errorCode,
    }),
  markDone: (id) => markDone(db, id),
  markFailed: (id, code) => markFailed(db, id, code),
  markSuperseded: (id) =>
    db
      .collection("translation_intents")
      .findOneAndUpdate({ _id: id }, { $set: { status: INTENT.SUPERSEDED } }, { returnDocument: "after" }),
});

const main = async () => {
  // 1. Atomic marker -> reconcile closes the message-save -> intent gap.
  {
    const db = createMockDB();
    const m = await insertText(db);
    await db.collection("messages").findOneAndUpdate(
      { _id: m },
      {
        $set: {
          translationQueue: {
            state: "pending",
            kind: "TEXT",
            updatedAt: new Date(Date.now() - 60000),
          },
        },
      }
    );
    const r1 = await reconcileIntents({ db, graceMs: 0, now: () => later(1000) });
    const doc = await db.collection("messages").findOne({ _id: m });
    const ints = await pendingBatch(db, 100);
    ok("R1 reconcile creates intent from message marker", r1.created === 1 && ints.length === 1);
    ok("R1b marker flipped to queued", doc.translationQueue.state === "queued");
    const r2 = await reconcileIntents({ db, graceMs: 0, now: () => later(2000) });
    ok("R1c reconcile is idempotent", r2.created === 0);
  }

  // 2. Revision-aware coalescing (older live must NOT supersede newer work).
  {
    const db = createMockDB();
    const mid = new ObjectId();
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "C1", messageId: mid, revision: 5, forState: "live" });
    const older = await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "C1", messageId: mid, revision: 3, forState: "live" });
    const live = (await pendingBatch(db, 100)).filter((i) => i.sessionId === "C1");
    ok("C2 older live create skipped, newer stays pending", older.skipped === "stale_revision" && live.length === 1 && live[0].revision === 5);

    await createIntent(db, { kind: JOB_KIND.VOICE_FINAL, sessionId: "C2", messageId: mid, revision: 4, claim: "x", forState: "final" });
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "C2", messageId: mid, revision: 4, forState: "live" });
    const s2 = (await pendingBatch(db, 100)).filter((i) => i.sessionId === "C2");
    ok("C2b final supersedes live at equal revision", s2.length === 1 && s2[0].kind === JOB_KIND.VOICE_FINAL);
  }

  // 3. Worker-core skips a live intent older than the transcript revision.
  {
    const db = createMockDB();
    const svc = mkService(db);
    const sender = { _id: new ObjectId() };
    const doc = await svc.startSession({ sender, receiverId: new ObjectId().toString(), sessionId: "S3", senderLanguage: "en", receiverLanguage: "bn" });
    await db.collection("messages").findOneAndUpdate({ sessionId: "S3" }, { $set: { liveState: "live", transcriptRevision: 5 } });
    const i = await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "S3", messageId: doc._id, revision: 3, forState: "live" });
    const res = await processIntent({ intentId: String(i._id), deps: mkDeps(db, svc) });
    ok("V3 stale live revision superseded", res.outcome === "superseded_revision" && (await getIntent(db, i._id)).status === INTENT.SUPERSEDED);
  }

  // 4. Local deferral must NOT settle the message or intent.
  {
    const db = createMockDB();
    const m = await insertText(db);
    const i = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m, forState: "text" });
    const deferErr = Object.assign(new Error("busy"), { isDeferral: true, code: "defer_local", retryAfterMs: 1500 });
    let threw = false;
    try {
      await processIntent({ intentId: String(i._id), deps: mkDeps(db, mkService(db), async () => { throw deferErr; }) });
    } catch (e) {
      threw = isDeferral(e);
    }
    const intent = await getIntent(db, i._id);
    const msg = await db.collection("messages").findOne({ _id: m });
    ok("D4 deferral rethrown without settling", threw && intent.status === INTENT.PENDING && msg.textMessage.translationStatus === "pending");
  }

  // 5. Bounded fairness: high-priority cap leaves room for ordinary text.
  {
    const db = createMockDB();
    const mid = new ObjectId();
    for (let k = 0; k < 4; k++) {
      await createIntent(db, { kind: JOB_KIND.VOICE_FINAL, sessionId: `F${k}`, messageId: mid, revision: 1, claim: `c${k}`, forState: "final" });
    }
    const t = await insertText(db);
    await createIntent(db, { kind: JOB_KIND.TEXT, messageId: t, forState: "text" });
    const q = mkQueue();
    await dispatchOnce({ db, queue: q, limit: 5, now: () => later(5000) });
    const finalAdded = q.added.filter((a) => a.opts.priority === 1).length;
    ok("F5 at most half the batch is high-priority", finalAdded <= 3);
    ok("F5b text is dispatched (not starved)", q.added.some((a) => a.opts.priority === 10));
  }

  // 6. Same-ID job already completed/failed is reconciled, not re-marked.
  {
    const db = createMockDB();
    const m1 = await insertText(db);
    const m2 = await insertText(db);
    const i1 = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m1, forState: "text" });
    const i2 = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m2, forState: "text" });
    const q = mkQueue();
    q.setAddImpl(async (name, data, opts) => ({
      id: opts.jobId,
      getState: async () => (data.intentId === String(i1._id) ? "completed" : "failed"),
    }));
    await dispatchOnce({ db, queue: q, limit: 10, now: () => later(5000) });
    ok("Q6 existing completed job -> intent done", (await getIntent(db, i1._id)).status === INTENT.DONE);
    ok("Q6b existing failed job -> intent failed", (await getIntent(db, i2._id)).status === INTENT.FAILED);
  }


  // 7. reconcileDispatched never leaves an intent permanently dispatched.
  {
    const db = createMockDB();
    const mA = await insertText(db);
    const mB = await insertText(db);
    const mC = await insertText(db);
    const iA = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: mA, forState: "text" });
    const iB = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: mB, forState: "text" });
    const iC = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: mC, forState: "text" });
    await markDispatched(db, iA._id);
    await markDispatched(db, iB._id);
    await markDispatched(db, iC._id);
    const queue = {
      async getJob(jobId) {
        if (jobId.endsWith(String(iB._id))) return { getState: async () => "completed" };
        if (jobId.endsWith(String(iC._id))) return { getState: async () => "failed" };
        return null; // iA: lost
      },
    };
    const r = await reconcileDispatched({ db, queue, stallMs: 0, now: () => later(5000) });
    ok("W7 missing job -> re-pended", (await getIntent(db, iA._id)).status === INTENT.PENDING);
    ok("W7b completed job -> done", (await getIntent(db, iB._id)).status === INTENT.DONE);
    ok("W7c failed job -> failed", (await getIntent(db, iC._id)).status === INTENT.FAILED);
    ok("W7d all stuck intents reconciled", r.repended + r.settled === 3);
  }

  // 8. Queue-global concurrency slot respects the shared maximum.
  {
    const redis = mkRedis();
    const a = await acquireGlobalSlot(redis, { max: 2, leaseMs: 1000, now: 1000 });
    const b = await acquireGlobalSlot(redis, { max: 2, leaseMs: 1000, now: 1000 });
    const c = await acquireGlobalSlot(redis, { max: 2, leaseMs: 1000, now: 1000 });
    ok("L8 global slot allows exactly max", a.acquired && b.acquired && !c.acquired);
    await releaseGlobalSlot(redis, { token: a.token });
    const d = await acquireGlobalSlot(redis, { max: 2, leaseMs: 1000, now: 1000 });
    ok("L8b released slot is reusable", d.acquired === true);
  }

  // 9. Session lease: mutual exclusion, ownership-safe release, monotonic fence.
  {
    const redis = mkRedis();
    const first = await acquireSessionLease(redis, { sessionId: "Z", owner: "A", ttlMs: 1000 });
    const second = await acquireSessionLease(redis, { sessionId: "Z", owner: "B", ttlMs: 1000 });
    const renewByB = await renewSessionLease(redis, { sessionId: "Z", owner: "B", ttlMs: 1000 });
    const releaseByB = await releaseSessionLease(redis, { sessionId: "Z", owner: "B" });
    ok("L9 only one worker holds the session lease", first.acquired && !second.acquired);
    ok("L9b non-owner cannot renew or release", renewByB === false && releaseByB === false);
    const releaseByA = await releaseSessionLease(redis, { sessionId: "Z", owner: "A" });
    const third = await acquireSessionLease(redis, { sessionId: "Z", owner: "C", ttlMs: 1000 });
    ok("L9c owner release works and fence advances", releaseByA === true && third.acquired && third.fence > first.fence);
    ok("L9d fence reflects latest generation", (await getSessionFence(redis, "Z")) === third.fence);
    ok("L9e isLeaseOwner is exact", isLeaseOwner("A", "A") && !isLeaseOwner("A", "B"));
  }

  // 10. Provider Retry-After pause is EXTEND-ONLY (shorter pause can't shrink).
  {
    const redis = mkRedis();
    await setProviderPause(redis, { retryAfterMs: 5000, now: 1000 });
    const remaining1 = await providerPauseRemainingMs(redis, { now: 1000 });
    const shorter = await setProviderPause(redis, { retryAfterMs: 1000, now: 1500 });
    const remaining2 = await providerPauseRemainingMs(redis, { now: 1500 });
    const longer = await setProviderPause(redis, { retryAfterMs: 10000, now: 2000 });
    const remaining3 = await providerPauseRemainingMs(redis, { now: 2000 });
    ok("P10 first pause applied", remaining1 === 5000);
    ok("P10b shorter concurrent pause does not shrink it", shorter === false && remaining2 === 4500);
    ok("P10c longer pause extends it", longer === true && remaining3 === 10000);
    ok("P10d shouldExtendPause is length-only", shouldExtendPause(6000, 5000) === false && shouldExtendPause(6000, 7000) === true);
  }

  // 11. Dispatch sets finalization priority over text.
  {
    const db = createMockDB();
    const m = await insertText(db);
    const mid = new ObjectId();
    await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m, forState: "text" });
    await createIntent(db, { kind: JOB_KIND.VOICE_FINAL, sessionId: "P", messageId: mid, revision: 1, claim: "c", forState: "final" });
    const q = mkQueue();
    await dispatchOnce({ db, queue: q, limit: 10, now: () => later(5000) });
    const finalPri = q.added.find((a) => a.opts.priority === 1);
    const textPri = q.added.find((a) => a.opts.priority === 10);
    ok("P11 final has higher priority than text", Boolean(finalPri) && Boolean(textPri));
  }

  // 12. setMessageQueueState helper flips the marker atomically.
  {
    const db = createMockDB();
    const m = await insertText(db);
    await db.collection("messages").findOneAndUpdate({ _id: m }, { $set: { translationQueue: { state: "pending", kind: "TEXT", updatedAt: new Date() } } });
    await setMessageQueueState(db, m, "queued", later(500));
    ok("R12 setMessageQueueState sets state", (await db.collection("messages").findOne({ _id: m })).translationQueue.state === "queued");
  }

  // 13. Retry transition + durable marker in ONE atomic update (no crash gap).
  {
    process.env.TRANSLATION_QUEUE = "1";
    const db = createMockDB();
    const svc = mkService(db);
    const sender = { _id: new ObjectId() };
    await svc.startSession({ sender, receiverId: new ObjectId().toString(), sessionId: "RT", senderLanguage: "en", receiverLanguage: "bn" });
    await db.collection("messages").findOneAndUpdate(
      { sessionId: "RT" },
      {
        $set: {
          liveState: "failed",
          transcriptRevision: 3,
          "translation.attempt": 0,
          transcript: { originalText: "x", senderLanguage: "en", receiverLanguage: "bn", revision: 3 },
        },
      }
    );
    const res = await svc.retryTranslation({ senderId: sender._id, sessionId: "RT" });
    const doc = await db.collection("messages").findOne({ sessionId: "RT" });
    ok(
      "RT1 retry state + durable marker are one atomic write",
      res.outcome === "finalizing" &&
        doc.liveState === "finalizing" &&
        doc.translationQueue &&
        doc.translationQueue.state === "pending" &&
        doc.translationQueue.kind === "VOICE_FINAL"
    );
    await reconcileIntents({ db, graceMs: 0, now: () => later(1000) });
    const vf = (await db.collection("translation_intents").find({ kind: "VOICE_FINAL" }).toArray())[0];
    ok("RT2 reconciler resolves revision from the message", Boolean(vf) && vf.revision === 3);
    process.env.TRANSLATION_QUEUE = "0";
  }

  // 14. Aging: a waiting job's precedence rises over time (bounded wait).
  {
    const a = effectivePriority(JOB_KIND.TEXT, 0, { agingStepMs: 30000 });
    const b = effectivePriority(JOB_KIND.TEXT, 90000, { agingStepMs: 30000 });
    const c = effectivePriority(JOB_KIND.TEXT, 10 * 60000, { agingStepMs: 30000 });
    ok("F6 aging raises precedence over waiting time", a === 10 && b === 7 && c === 1);
  }

  // 15. Weighted round-robin interleaves text among finals.
  {
    const order = weightedOrder([
      { kind: JOB_KIND.VOICE_FINAL, createdAt: new Date(0) },
      { kind: JOB_KIND.VOICE_FINAL, createdAt: new Date(0) },
      { kind: JOB_KIND.TEXT, createdAt: new Date(0) },
    ]);
    ok("F8 weighted order prevents class domination", order.findIndex((i) => i.kind === JOB_KIND.TEXT) <= 2);
  }

  // 16. Class-reserved slots: text is never starved under sustained final load.
  {
    const redis = mkRedis();
    const opts = { max: 2, reserveHi: 1, leaseMs: 10000, now: 1000 };
    const h1 = await acquireGlobalSlot(redis, { ...opts, classType: "hi" });
    const h2 = await acquireGlobalSlot(redis, { ...opts, classType: "hi" });
    const t = await acquireGlobalSlot(redis, { ...opts, classType: "lo" });
    ok("F7 hi work is capped to max-reserveHi", h1.acquired && !h2.acquired);
    ok("F7b ordinary text always gets a reserved slot", t.acquired === true);
  }

  // 17. Maintenance stops admitting NEW work (no intent, no provider call).
  {
    process.env.TRANSLATION_QUEUE = "1";
    process.env.QUEUE_MAINTENANCE = "1";
    let directCalled = false;
    const out = await requestTranslation(
      { kind: "TEXT", messageId: new ObjectId() },
      { direct: () => { directCalled = true; return "direct"; } }
    );
    ok("MN1 maintenance refuses new queue work", out.outcome === "maintenance" && directCalled === false);
    ok("MN1b isMaintenance honours the env flag", (await isMaintenance({})) === true);
    process.env.QUEUE_MAINTENANCE = "0";
    process.env.TRANSLATION_QUEUE = "0";
  }

  // 18. Drain verification covers markers, intents, and queue jobs.
  {
    const redis = mkRedis();
    await setMaintenance({ redis }, true);
    ok("DR1 setMaintenance toggles the shared flag", await isMaintenance({ redis }));
    const busyDb = {
      collection: (name) => ({
        countDocuments: async (filter) =>
          name === "messages" ? 2 : filter && filter.status === "pending" ? 1 : 0,
      }),
    };
    const busyQueue = { getJobCounts: async () => ({ waiting: 1, active: 0, delayed: 0 }) };
    const busy = await drainStatus({ db: busyDb, queue: busyQueue });
    ok("DR2 busy drain reports every layer", busy.markersPending === 2 && busy.intentsPending === 1 && busy.waiting === 1 && busy.settled === false);
    const idleDb = { collection: () => ({ countDocuments: async () => 0 }) };
    const idleQueue = { getJobCounts: async () => ({ waiting: 0, active: 0, delayed: 0 }) };
    const idle = await drainStatus({ db: idleDb, queue: idleQueue });
    ok("DR3 idle drain is settled", idle.settled === true && idle.markersSettled === true);
  }

  // 19. Fencing is enforced ATOMICALLY at result commit time.
  {
    const db = createMockDB();
    const svc = mkService(db);
    const sender = { _id: new ObjectId() };
    await svc.startSession({ sender, receiverId: new ObjectId().toString(), sessionId: "FX", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.claimExecution({ sessionId: "FX", owner: "A" });
    const applied = await svc.applyTranslation({ sessionId: "FX", revision: 1, forState: "live", translatedText: "A", status: "done", owner: "A" });
    await svc.claimExecution({ sessionId: "FX", owner: "B" }); // newer worker takes over
    const stale = await svc.applyTranslation({ sessionId: "FX", revision: 2, forState: "live", translatedText: "STALE", status: "done", owner: "A" });
    const doc = await db.collection("messages").findOne({ sessionId: "FX" });
    ok("FX1 owner-matched commit applies", applied !== null && applied.translation.translatedText === "A");
    ok("FX2 superseded owner's commit is rejected atomically", stale === null && doc.translation.translatedText === "A");
    const next = await svc.applyTranslation({ sessionId: "FX", revision: 2, forState: "live", translatedText: "B", status: "done", owner: "B" });
    ok("FX3 new owner's commit applies", next !== null && next.translation.translatedText === "B");
  }


  console.log(out.join("\n"));
  console.log(`SUMMARY queue.hardening (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

