// Hardening regression tests (MOCKED db/translation; no real services).
import { ObjectId } from "mongodb";
import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE } from "../../src/lib/server/live.js";
import { applyLiveMessage, mergeOne, readableTranslation, hasReadableTranslation } from "../../src/lib/client/liveReducer.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function mk({ translate } = {}) {
  const db = createMockDB();
  const svc = createLiveService({
    getDB: async () => db,
    translateText: translate || (async (t) => `T:${t}`),
    getIO: () => null,
    now: () => new Date(),
  });
  return { db, svc, sender: { _id: new ObjectId() }, receiverId: new ObjectId().toString() };
}

const validState = (s) => s === LIVE_STATE.LIVE || s === LIVE_STATE.FINALIZING;

const main = async () => {
  // 2. Persistence failure after a successful provider response.
  {
    const { svc, sender, receiverId, db } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "P2", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "P2", revision: 1, originalText: "hello" });
    await delay(15);
    // Establish the prior readable translation the way the segment pipeline does.
    await svc.applyTranslation({ sessionId: "P2", revision: 1, forState: "live", translatedText: "T:hello", status: "done" });
    const col = db.collection("messages");
    const realUpdate = col.findOneAndUpdate.bind(col);
    col.findOneAndUpdate = async (filter, update, opts) => {
      if (update && update.$set && update.$set.liveState === "final") {
        throw new Error("db down");
      }
      return realUpdate(filter, update, opts);
    };
    await svc.finalizeSession({ senderId: sender._id, sessionId: "P2", revision: 2, originalText: "hello" });
    await delay(20);
    const doc = col.docs[0];
    ok("P2 persistence failure -> stays non-terminal (no false Final)", validState(doc.liveState));
    ok("P2b prior readable translation preserved", readableTranslation(doc) === "T:hello");
  }

  // 3. Previous translation remains readable after a FINAL failure.
  {
    const { svc, sender, receiverId, db } = mk({
      translate: async (t) => {
        if (t === "BOOM") throw Object.assign(new Error("boom"), { code: "provider_http" });
        return `T:${t}`;
      },
    });
    await svc.startSession({ sender, receiverId, sessionId: "P3", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "P3", revision: 1, originalText: "hello" });
    await delay(15);
    // Establish the prior readable translation the way the segment pipeline does.
    await svc.applyTranslation({ sessionId: "P3", revision: 1, forState: "live", translatedText: "T:hello", status: "done" });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "P3", revision: 2, originalText: "BOOM" });
    await delay(20);
    const doc = db.collection("messages").docs[0];
    ok("P3 final failed -> state failed", doc.liveState === LIVE_STATE.FAILED);
    ok("P3b prior translation still readable", doc.translation.translatedText === "T:hello" && doc.translation.status === "failed");
    ok("P3c error code recorded safely", doc.translation.errorCode === "provider_http");
  }

  // 4. Receiver sees clearly labeled original text when no translation exists.
  {
    const msg = { kind: "live", transcriptRevision: 1, transcript: { originalText: "src" }, translation: { translatedText: null, status: "failed", revision: 0 } };
    ok("P4 no translation -> not readable", hasReadableTranslation(msg) === false);
    ok("P4b falls back to source text", readableTranslation(msg) === "src");
  }

  // 5. Retry completes in the SAME message.
  {
    let failOnce = true;
    const { svc, sender, receiverId, db } = mk({
      translate: async (t) => {
        if (t === "BOOM" && failOnce) {
          failOnce = false;
          throw Object.assign(new Error("boom"), { code: "provider_http" });
        }
        return `T:${t}`;
      },
    });
    await svc.startSession({ sender, receiverId, sessionId: "P5", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "P5", revision: 1, originalText: "BOOM" });
    await delay(20);
    const r = await svc.retryTranslation({ senderId: sender._id, sessionId: "P5" });
    await delay(20);
    const doc = db.collection("messages").docs[0];
    ok("P5 retry -> finalizing", r.outcome === "finalizing");
    ok("P5b retry reaches Final in the SAME doc", doc.liveState === LIVE_STATE.FINAL && db.collection("messages").docs.length === 1);
  }

  // 6. Concurrent retry requests produce ONE active attempt.
  {
    const { svc, sender, receiverId } = mk({
      translate: async (t) => {
        if (t === "BOOM") {
          await delay(60);
          throw Object.assign(new Error("boom"), { code: "provider_http" });
        }
        return `T:${t}`;
      },
    });
    await svc.startSession({ sender, receiverId, sessionId: "P6", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "P6", revision: 1, originalText: "BOOM" });
    await delay(90); // let the first (final) attempt finish failing
    const a = await svc.retryTranslation({ senderId: sender._id, sessionId: "P6" });
    const b = await svc.retryTranslation({ senderId: sender._id, sessionId: "P6" });
    ok("P6 first retry claimed", a.outcome === "finalizing");
    ok("P6b second retry is in_progress (one active)", b.outcome === "in_progress");
  }

  // 7. An outdated attempt cannot overwrite a newer correction.
  {
    const { svc, sender, receiverId, db } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "P7", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "P7", revision: 1, originalText: "first" });
    await delay(15);
    const c = await svc.correctTranscript({ senderId: sender._id, sessionId: "P7", revision: 2, originalText: "corrected" });
    const stale = await svc.applyTranslation({ sessionId: "P7", revision: 1, forState: "final", translatedText: "STALE", status: "done", claim: "old-claim" });
    await delay(15);
    const doc = db.collection("messages").docs[0];
    ok("P7 correction applied", c.outcome === "finalizing" && doc.transcript.originalText === "corrected");
    ok("P7b stale attempt ignored (claim mismatch)", stale === null && doc.translation.translatedText !== "STALE");
  }

  // 8. Failed -> Retrying -> Final works in CLIENT merging.
  {
    const failed = { liveState: "failed", transcriptRevision: 2, translation: { translatedText: "T", revision: 2, status: "failed" } };
    const retrying = { liveState: "finalizing", transcriptRevision: 2, translation: { translatedText: "T", revision: 2, status: "retrying" } };
    const final = { liveState: "final", transcriptRevision: 2, translation: { translatedText: "T2", revision: 2, status: "done", forState: "final" } };
    ok("P8 failed -> finalizing", mergeOne(failed, retrying).liveState === "finalizing");
    ok("P8b finalizing -> final", mergeOne(retrying, final).liveState === "final");
    ok("P8c final is terminal", mergeOne(final, { liveState: "live", transcriptRevision: 9 }).liveState === "final");
  }

  // 9. Unauthorized correction/retry is rejected.
  {
    const { svc, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "P9", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "P9", revision: 1, originalText: "x" });
    await delay(15);
    const r = await svc.retryTranslation({ senderId: new ObjectId(), sessionId: "P9" });
    const c = await svc.correctTranscript({ senderId: new ObjectId(), sessionId: "P9", revision: 5, originalText: "y" });
    ok("P9 unauthorized retry -> forbidden", r.outcome === "forbidden");
    ok("P9b unauthorized correction -> forbidden", c.outcome === "forbidden");
  }

  // 10 + 11. Final cannot regress; stale history does not duplicate/overwrite.
  {
    let msgs = [];
    msgs = applyLiveMessage(msgs, { _id: "m1", kind: "live", liveState: "final", transcriptRevision: 3, transcript: { originalText: "final" }, translation: { revision: 3, status: "done", translatedText: "T:final", forState: "final" } });
    msgs = applyLiveMessage(msgs, { _id: "m1", kind: "live", liveState: "live", transcriptRevision: 9, transcript: { originalText: "late" }, translation: { revision: 9, status: "done", translatedText: "late" } });
    ok("P11 no duplicate bubble (same _id)", msgs.length === 1);
    ok("P11b Final not overwritten by late live", msgs[0].liveState === "final" && msgs[0].transcriptRevision === 3);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY live.hardening (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

