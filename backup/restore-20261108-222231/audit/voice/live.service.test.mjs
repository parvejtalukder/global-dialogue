// Service tests with MOCKED db / auth / translation (no real DB, no network).
// Proves atomicity + idempotency + authorization + coalescing behaviour.
import { ObjectId } from "mongodb";
import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE } from "../../src/lib/server/live.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (name, cond) => {
  out.push(`${cond ? "PASS" : "FAIL"} - ${name}`);
  cond ? pass++ : fail++;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function mk({ translate } = {}) {
  const db = createMockDB();
  const translateText = translate || (async (text) => `T:${text}`);
  const svc = createLiveService({
    getDB: async () => db,
    translateText,
    getIO: () => null,
    now: () => new Date(),
  });
  return { db, svc, sender: { _id: new ObjectId() }, receiverId: new ObjectId().toString() };
}

const main = async () => {
  // ---- A. idempotent session creation ----
  {
    const { svc, sender, receiverId, db } = mk();
    const a = await svc.startSession({ sender, receiverId, sessionId: "S-A", senderLanguage: "en", receiverLanguage: "bn" });
    const b = await svc.startSession({ sender, receiverId, sessionId: "S-A", senderLanguage: "en", receiverLanguage: "bn" });
    ok("A1 session creation is idempotent (same _id)", String(a._id) === String(b._id));
    ok("A2 only ONE document created", db.collection("messages").docs.length === 1);
  }

  // ---- B. snapshot lifecycle ----
  {
    const { svc, sender, receiverId, db } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "S-B", senderLanguage: "en", receiverLanguage: "bn" });
    const r1 = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-B", revision: 1, originalText: "hello" });
    const r2 = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-B", revision: 2, originalText: "hello world" });
    const rStale = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-B", revision: 1, originalText: "hello" });
    const rIdem = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-B", revision: 2, originalText: "hello world" });
    const rConflict = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-B", revision: 2, originalText: "DIFFERENT" });
    const rForbidden = await svc.applySnapshot({ senderId: new ObjectId(), sessionId: "S-B", revision: 3, originalText: "x" });
    ok("B1 rev1 accepted", r1.outcome === "accepted");
    ok("B2 rev2 accepted", r2.outcome === "accepted");
    ok("B3 older rev -> stale", rStale.outcome === "stale");
    ok("B4 identical rev+payload -> idempotent", rIdem.outcome === "idempotent");
    ok("B5 same rev, different payload -> conflict", rConflict.outcome === "conflict");
    ok("B6 wrong sender -> forbidden", rForbidden.outcome === "forbidden");
    const doc = db.collection("messages").docs[0];
    ok("B7 transcript revision is newest (2)", doc.transcriptRevision === 2 && doc.transcript.originalText === "hello world");
  }

  // ---- C. atomic single-winner (concurrency modelled: same rev) ----
  {
    const { svc, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "S-C", senderLanguage: "en", receiverLanguage: "bn" });
    const w1 = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-C", revision: 1, originalText: "first" });
    const w2 = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-C", revision: 1, originalText: "second" });
    ok("C1 only first writer accepted", w1.outcome === "accepted" && w2.outcome !== "accepted");
  }

  // ---- D. late/regressing translation cannot overwrite newer ----
  {
    const { svc, sender, receiverId, db } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "S-D", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "S-D", revision: 1, originalText: "a" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "S-D", revision: 2, originalText: "ab" });
    await delay(20);

    // EVENT-DRIVEN (RESTORED): a changed snapshot IMMEDIATELY translates the cumulative
    // transcript through the shared coalescer — one active request per session, newest
    // revision wins. No interval, no sentence gate.
    const afterSnapshots = db.collection("messages").docs[0].translation;
    ok(
      "D0 a changed snapshot triggers live translation of the cumulative transcript",
      afterSnapshots.status === "done" && String(afterSnapshots.translatedText || "").endsWith("ab")
    );
    ok("D0b the newest revision won (older content was coalesced, not lost)", afterSnapshots.revision === 2);

    // The atomic guard itself is exercised directly: only a NEWER revision may commit.
    const okNew = await svc.applyTranslation({ sessionId: "S-D", revision: 3, forState: "live", translatedText: "NEW", status: "done" });
    const before = db.collection("messages").docs[0].translation;
    ok("D1 a newer live translation commits", Boolean(okNew) && before.revision === 3 && before.translatedText === "NEW");

    const applied = await svc.applyTranslation({ sessionId: "S-D", revision: 2, forState: "live", translatedText: "OLD", status: "done" });
    const after = db.collection("messages").docs[0].translation;
    ok("D2 late older translation ignored (no regress)", applied === null && after.revision === 3 && after.translatedText === before.translatedText);
  }

  // ---- E. finalization terminal + priority ----
  {
    const { svc, sender, receiverId, db } = mk({ translate: async (t) => { await delay(8); return `T:${t}`; } });
    await svc.startSession({ sender, receiverId, sessionId: "S-E", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "S-E", revision: 1, originalText: "one" });
    const fz = await svc.finalizeSession({ senderId: sender._id, sessionId: "S-E", revision: 5, originalText: "one full" });
    const duringFinal = await svc.applyTranslation({ sessionId: "S-E", revision: 9, forState: "live", translatedText: "LATE-LIVE", status: "done" });
    const snapAfterFz = await svc.applySnapshot({ senderId: sender._id, sessionId: "S-E", revision: 6, originalText: "more" });
    await delay(40); // final translation applies
    const doc = db.collection("messages").docs[0];
    const finalAgain = await svc.finalizeSession({ senderId: sender._id, sessionId: "S-E", revision: 5, originalText: "one full" });
    const finalConflict = await svc.finalizeSession({ senderId: sender._id, sessionId: "S-E", revision: 5, originalText: "DIFFERENT" });
    const liveAfterFinal = await svc.applyTranslation({ sessionId: "S-E", revision: 99, forState: "live", translatedText: "X", status: "done" });
    ok("E1 finalize -> finalizing", fz.outcome === "finalizing");
    ok("E2 live result during finalizing ignored", duringFinal === null);
    ok("E3 snapshot while finalizing rejected (not_live)", snapAfterFz.outcome === "not_live");
    ok("E4 final translation reached terminal 'final'", doc.liveState === LIVE_STATE.FINAL && doc.translation.forState === "final");
    ok("E5 re-finalize identical -> idempotent_final", finalAgain.outcome === "idempotent_final");
    ok("E6 re-finalize conflicting -> terminal reject", finalConflict.outcome === "terminal");
    ok("E7 live result after final ignored", liveAfterFinal === null && db.collection("messages").docs[0].liveState === LIVE_STATE.FINAL);
  }

  // ---- F. stale-session recovery ----
  {
    const { svc, sender, receiverId, db } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "S-F", senderLanguage: "en", receiverLanguage: "bn" });
    db.collection("messages").docs[0].updatedAt = new Date(Date.now() - 10 * 60 * 1000);
    await svc.recoverStale({ maxIdleMs: 60000 });
    ok("F1 stale live session -> interrupted", db.collection("messages").docs[0].liveState === LIVE_STATE.INTERRUPTED);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY live.service (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

