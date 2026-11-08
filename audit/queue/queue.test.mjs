// Shared translation-queue tests (MOCKED db/queue/redis; no real services).
import { ObjectId } from "mongodb";
import { createMockDB } from "../voice/mockdb.mjs";
import {
  createIntent,
  pendingBatch,
  markDispatched,
  markDone,
  markFailed,
  recoverStalled,
  getIntent,
  JOB_KIND,
  INTENT,
} from "../../src/lib/queue/intents.js";
import { dispatchOnce } from "../../src/lib/queue/dispatcher-core.js";
import { processIntent, isTransientError } from "../../src/lib/queue/worker-core.js";
import {
  acquireProviderSlot,
  setProviderPause,
  providerPauseRemainingMs,
} from "../../src/lib/queue/ratelimit.js";
import { requestTranslation, queueEnabled } from "../../src/lib/queue/executor.js";
import { createLiveService } from "../../src/lib/server/live.js";
import { applyTextTranslation } from "../../src/lib/server/translation-apply.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const mkQueue = () => {
  const added = [];
  let failNext = false;
  return {
    added,
    failNextAdd() {
      failNext = true;
    },
    async add(name, data, opts) {
      if (failNext) {
        failNext = false;
        throw new Error("redis unavailable");
      }
      added.push({ name, data, opts });
      return { id: opts.jobId };
    },
  };
};

const mkRedis = () => {
  const store = new Map();
  return {
    async incr(k) {
      const v = (Number(store.get(k)) || 0) + 1;
      store.set(k, v);
      return v;
    },
    async pexpire() {
      return 1;
    },
    async set(k, v) {
      store.set(k, v);
      return "OK";
    },
    async get(k) {
      return store.has(k) ? store.get(k) : null;
    },
  };
};

const mkSvc = (db) =>
  createLiveService({
    getDB: async () => db,
    translateText: async (t) => `T:${t}`,
    getIO: () => null,
    now: () => new Date(),
  });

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

const mkDeps = (db, service) => {
  const events = [];
  return {
    events,
    deps: {
      loadIntent: (id) => getIntent(db, id),
      loadMessage: (intent) =>
        db.collection("messages").findOne({ _id: intent.messageId }),
      translateText: async (t) => `T:${t}`,
      applyText: async ({ intent, translatedText, status, errorCode }) => {
        return applyTextTranslation({
          db,
          messageId: intent.messageId,
          translatedText,
          status,
          errorCode,
          emit: (doc, st) => {
            events.push({
              event:
                st === "done" ? "messageTranslated" : "messageTranslationFailed",
              id: String(doc._id),
            });
          },
        });
      },
      applyLive: async ({ intent, translatedText, status, errorCode }) =>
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
          .findOneAndUpdate(
            { _id: id },
            { $set: { status: INTENT.SUPERSEDED } },
            { returnDocument: "after" }
          ),
    },
  };
};

const main = async () => {
  // 1. Two distinct text messages are BOTH translated (never coalesced).
  {
    process.env.TRANSLATION_QUEUE = "0";
    const db = createMockDB();
    const m1 = await insertText(db);
    const m2 = await insertText(db);
    const i1 = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m1, forState: "text" });
    const i2 = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m2, forState: "text" });
    const q = mkQueue();
    const r = await dispatchOnce({ db, queue: q, limit: 10 });
    ok("T1 dispatcher enqueues BOTH text jobs", r.dispatched === 2 && q.added.length === 2);
    const { deps } = mkDeps(db, mkSvc(db));
    await processIntent({ intentId: String(i1._id), deps });
    await processIntent({ intentId: String(i2._id), deps });
    const d1 = await db.collection("messages").findOne({ _id: m1 });
    const d2 = await db.collection("messages").findOne({ _id: m2 });
    ok(
      "T1b both distinct texts translated independently",
      d1.textMessage.translationStatus === "done" &&
        d1.textMessage.translatedText === "T:hello" &&
        d2.textMessage.translationStatus === "done"
    );
  }

  // 2. Duplicate delivery does not duplicate or regress message state.
  {
    const db = createMockDB();
    const m = await insertText(db);
    const i = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m, forState: "text" });
    const { deps, events } = mkDeps(db, mkSvc(db));
    await processIntent({ intentId: String(i._id), deps });
    const first = await db.collection("messages").findOne({ _id: m });
    const again = await processIntent({ intentId: String(i._id), deps });
    const second = await db.collection("messages").findOne({ _id: m });
    ok(
      "T2 duplicate run is idempotent (no duplicate/regress)",
      again.outcome === "already_settled" &&
        second.textMessage.translatedText === first.textMessage.translatedText
    );
    ok(
      "T2b exactly one translated event emitted",
      events.filter((e) => e.event === "messageTranslated").length === 1
    );
  }

  // 3. Latest voice revision wins; no unbounded backlog.
  {
    const db = createMockDB();
    const mid = new ObjectId();
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "S1", messageId: mid, revision: 1, forState: "live" });
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "S1", messageId: mid, revision: 2, forState: "live" });
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "S1", messageId: mid, revision: 3, forState: "live" });
    const pend = await pendingBatch(db, 100);
    const live = pend.filter((i) => i.kind === JOB_KIND.VOICE_LIVE && i.sessionId === "S1");
    ok("V3 only the latest live revision stays pending", live.length === 1 && live[0].revision === 3);
  }

  // 4. Final supersedes all queued live work.
  {
    const db = createMockDB();
    const mid = new ObjectId();
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "S2", messageId: mid, revision: 1, forState: "live" });
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "S2", messageId: mid, revision: 2, forState: "live" });
    await createIntent(db, { kind: JOB_KIND.VOICE_FINAL, sessionId: "S2", messageId: mid, revision: 2, claim: "c1", forState: "final" });
    const pend = await pendingBatch(db, 100);
    const s2 = pend.filter((i) => i.sessionId === "S2");
    ok("F4 final supersedes queued live", s2.length === 1 && s2[0].kind === JOB_KIND.VOICE_FINAL);
  }


  // 5. Text is not starved by voice.
  {
    const db = createMockDB();
    const m = await insertText(db);
    const mid = new ObjectId();
    await createIntent(db, { kind: JOB_KIND.VOICE_LIVE, sessionId: "S5", messageId: mid, revision: 1, forState: "live" });
    await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m, forState: "text" });
    const q = mkQueue();
    await dispatchOnce({ db, queue: q, limit: 10 });
    ok("S5 text and voice jobs both dispatched", q.added.length === 2);
  }

  // 6. MongoDB success + Redis enqueue failure is recoverable (durable outbox).
  {
    const db = createMockDB();
    const m = await insertText(db);
    const i = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m, forState: "text" });
    const q = mkQueue();
    q.failNextAdd();
    const r1 = await dispatchOnce({ db, queue: q, limit: 10 });
    const mid = await getIntent(db, i._id);
    ok(
      "M6 enqueue failure leaves intent pending (not lost)",
      r1.dispatched === 0 && mid.status === INTENT.PENDING
    );
    const r2 = await dispatchOnce({ db, queue: q, limit: 10 });
    ok("M6b recovered on a later dispatch pass", r2.dispatched === 1 && q.added.length === 1);
    ok("M6c job id is deterministic and content-free", q.added[0].opts.jobId === `tr-${String(i._id)}`);
  }

  // 7. Worker crash/restart recovery and stale-ownership rejection.
  {
    const db = createMockDB();
    const m = await insertText(db);
    const i = await createIntent(db, { kind: JOB_KIND.TEXT, messageId: m, forState: "text" });
    await markDispatched(db, i._id);
    await recoverStalled(db, 0, new Date(Date.now() + 1000));
    ok("W7 crashed dispatcher work recovered to pending", (await getIntent(db, i._id)).status === INTENT.PENDING);

    const svc = mkSvc(db);
    const sender = { _id: new ObjectId() };
    const doc = await svc.startSession({
      sender,
      receiverId: new ObjectId().toString(),
      sessionId: "S3",
      senderLanguage: "en",
      receiverLanguage: "bn",
    });
    await db.collection("messages").findOneAndUpdate(
      { sessionId: "S3" },
      { $set: { liveState: "finalizing", transcriptRevision: 2, "translation.claim": "good" } }
    );
    const stale = await createIntent(db, {
      kind: JOB_KIND.VOICE_FINAL,
      sessionId: "S3",
      messageId: doc._id,
      revision: 2,
      claim: "wrong",
      forState: "final",
    });
    const { deps } = mkDeps(db, svc);
    const res = await processIntent({ intentId: String(stale._id), deps });
    ok("W7b stale claim cannot apply (superseded)", res.outcome === "superseded_claim");
  }

  // 8. Late results cannot overwrite newer revisions / corrections.
  {
    const db = createMockDB();
    const svc = mkSvc(db);
    const sender = { _id: new ObjectId() };
    await svc.startSession({
      sender,
      receiverId: new ObjectId().toString(),
      sessionId: "S4",
      senderLanguage: "en",
      receiverLanguage: "bn",
    });
    await svc.applyTranslation({ sessionId: "S4", revision: 2, forState: "live", translatedText: "NEW", status: "done" });
    const late = await svc.applyTranslation({ sessionId: "S4", revision: 1, forState: "live", translatedText: "OLD", status: "done" });
    const doc = await db.collection("messages").findOne({ sessionId: "S4" });
    ok("L8 late live result rejected (newer wins)", late === null && doc.translation.translatedText === "NEW");

    const m = await insertText(db);
    const a = await applyTextTranslation({ db, messageId: m, translatedText: "T", status: "done" });
    const b = await applyTextTranslation({ db, messageId: m, translatedText: "T2", status: "done" });
    ok("L8b duplicate text apply guarded (no regress)", a !== null && b === null);
  }


  // 9. Unauthorized retry / session access is rejected.
  {
    const db = createMockDB();
    const svc = mkSvc(db);
    const sender = { _id: new ObjectId() };
    await svc.startSession({
      sender,
      receiverId: new ObjectId().toString(),
      sessionId: "S6",
      senderLanguage: "en",
      receiverLanguage: "bn",
    });
    const out1 = await svc.retryTranslation({ senderId: new ObjectId(), sessionId: "S6" });
    const s = await svc.getSession({ senderId: new ObjectId(), sessionId: "S6" });
    ok("A9 unauthorized retry rejected", out1.outcome === "forbidden");
    ok("A9b unauthorized session read is null", s === null);
  }

  // 10. Multiple workers respect a shared provider limit.
  {
    const redis = mkRedis();
    let allowed = 0;
    let denied = 0;
    for (let k = 0; k < 5; k++) {
      const r = await acquireProviderSlot(redis, { max: 3, durationMs: 1000, now: 1000 });
      r.allowed ? allowed++ : denied++;
    }
    ok("R10 shared limit allows 3, denies 2 across workers", allowed === 3 && denied === 2);
    await setProviderPause(redis, { retryAfterMs: 5000 });
    ok("R10b provider Retry-After pause is honored", (await providerPauseRemainingMs(redis, { now: Date.now() })) > 0);
    ok(
      "E rate_limit is transient, truncated is terminal",
      isTransientError({ code: "provider_rate_limit" }) === true &&
        isTransientError({ code: "provider_truncated" }) === false
    );
  }

  // 11. Queue disabled -> caller's direct path is preserved (no behavior change).
  {
    process.env.TRANSLATION_QUEUE = "0";
    let called = false;
    await requestTranslation({ kind: "TEXT" }, { direct: () => { called = true; return "direct"; } });
    ok("X queue disabled preserves current direct path", called === true && queueEnabled() === false);
  }

  // 12. Integration: a live snapshot/finalize yields durable intents (queue ON).
  {
    process.env.TRANSLATION_QUEUE = "1";
    const db = createMockDB();
    const svc = createLiveService({
      getDB: async () => db,
      translateText: async (t) => `T:${t}`,
      getIO: () => null,
      now: () => new Date(),
    });
    const sender = { _id: new ObjectId() };
    await svc.startSession({
      sender,
      receiverId: new ObjectId().toString(),
      sessionId: "S9",
      senderLanguage: "en",
      receiverLanguage: "bn",
    });
    await svc.applySegment({ senderId: sender._id, sessionId: "S9", index: 0, revision: 1, text: "hi" });
    await delay(30);
    let pend = await pendingBatch(db, 100);
    ok("I segment -> durable live intent", pend.some((i) => i.sessionId === "S9" && i.kind === JOB_KIND.VOICE_LIVE));
    await svc.applySnapshot({ senderId: sender._id, sessionId: "S9", revision: 2, originalText: "hi there" });
    await delay(30);
    // A snapshot is transcript-only now: the growing transcript is no longer enqueued
    // for translation (latest-only coalescing would drop distinct sentences), so the
    // durable live intent must still be exactly the one created by the segment.
    pend = await pendingBatch(db, 100);
    ok(
      "I1 snapshot does not enqueue its own live intent",
      pend.filter((i) => i.sessionId === "S9" && i.kind === JOB_KIND.VOICE_LIVE).length === 1
    );
    await svc.finalizeSession({ senderId: sender._id, sessionId: "S9", revision: 3, originalText: "hello world" });
    await delay(30);
    pend = await pendingBatch(db, 100);
    const s9 = pend.filter((i) => i.sessionId === "S9");
    ok("I2 finalize supersedes live (only final queued)", s9.length === 1 && s9[0].kind === JOB_KIND.VOICE_FINAL);
    process.env.TRANSLATION_QUEUE = "0";
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY queue (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

