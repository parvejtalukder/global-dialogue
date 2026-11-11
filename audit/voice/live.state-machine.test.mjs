// PART 2 (b) - SERVER-SIDE SESSION STATE MACHINE: atomicity, races, claim fences.
//
// Every transition (live -> finalizing -> final/failed) is a GUARDED findOneAndUpdate: the
// precondition is part of the write, so concurrent double-submits and late/superseded worker
// results cannot corrupt a session or overwrite an authoritative Final with partial text.
//
// Run: node audit/voice/live.state-machine.test.mjs
import { ObjectId } from "mongodb";
import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE } from "../../src/lib/server/live.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// A provider whose completion is controlled by the test, so a session can be held
// mid-finalization while a second request/timer races it.
const gatedProvider = () => {
  const calls = [];
  let release = null;
  let gate = null;
  const translateText = async (text, source, target, options) => {
    calls.push({ text, source, target, options });
    if (!gate) {
      gate = new Promise((resolve) => {
        release = resolve;
      });
    }
    await gate;
    return `T[${target}]:${text}`;
  };
  return { calls, translateText, release: () => release && release() };
};

const mk = ({ translateText } = {}) => {
  const db = createMockDB();
  const calls = [];
  const translate =
    translateText ||
    (async (text, source, target) => {
      calls.push({ text, source, target });
      return `T:${text}`;
    });
  const svc = createLiveService({
    getDB: async () => db,
    translateText: translate,
    getIO: () => null,
    now: () => new Date(),
  });
  const sender = { _id: new ObjectId() };
  const receiverId = new ObjectId();
  // Seed the recipient so the target-language resolution has a real user to read.
  db.collection("users").docs.push({ _id: receiverId, language: "hi" });
  return { db, svc, calls, sender, receiver: receiverId };
};

const docFor = (db, sessionId) => db.collection("messages").docs.find((d) => d.sessionId === sessionId);
const start = (svc, sender, receiver, sessionId, extra = {}) =>
  svc.startSession({
    sender,
    receiverId: receiver.toString(),
    sessionId,
    senderLanguage: "bn",
    receiverLanguage: "hi",
    ...extra,
  });

const main = async () => {
  // S1. Concurrent double-submit of the SAME finalize: one handoff, one provider call.
  {
    const p = gatedProvider();
    const { db, svc, sender, receiver } = mk({ translateText: p.translateText });
    await start(svc, sender, receiver, "SM-1");
    const first = svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-1",
      revision: 1,
      originalText: "hello",
      awaitFinal: true,
    });
    await delay(5);
    const second = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-1",
      revision: 1,
      originalText: "hello",
    });
    ok("S1a the first finalize claimed the session", docFor(db, "SM-1").liveState === LIVE_STATE.FINALIZING);
    ok("S1b the duplicate is reported as already finalizing", second.outcome === "idempotent_finalizing");
    ok("S1c the duplicate started no second provider call", p.calls.length === 1);
    const claimBefore = docFor(db, "SM-1").translation.claim;
    p.release();
    const res = await first;
    const doc = docFor(db, "SM-1");
    ok("S1d the first finalize completed", res.outcome === "finalizing" && doc.liveState === LIVE_STATE.FINAL);
    ok("S1e the claim never changed under the duplicate", doc.translation.claim === claimBefore);
    ok("S1f exactly one provider call was made for the final", p.calls.length === 1);
  }

  // S2. Two finalizes with DIFFERENT revisions racing while LIVE: the first wins atomically.
  {
    const p = gatedProvider();
    const { db, svc, sender, receiver } = mk({ translateText: p.translateText });
    await start(svc, sender, receiver, "SM-2");
    await svc.applySnapshot({ senderId: sender._id, sessionId: "SM-2", revision: 1, originalText: "first" });
    void svc.finalizeSession({ senderId: sender._id, sessionId: "SM-2", revision: 1, originalText: "first" });
    await delay(5);
    const loser = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-2",
      revision: 2,
      originalText: "second (newer revision, later request)",
    });
    const doc = docFor(db, "SM-2");
    ok("S2a the newer-revision latecomer is refused", loser.outcome === "conflict");
    ok("S2b the winner's transcript is intact", doc.transcript.originalText === "first");
    ok("S2c the revision was not overwritten", doc.transcriptRevision === 1);
    ok("S2d the session is still owned by exactly one claim", typeof doc.translation.claim === "string" && doc.translation.claim.length > 0);
    p.release();
    await delay(10);
    ok("S2e the loser never reached the provider", p.calls.filter((c) => c.text.includes("second")).length === 0);
  }

  // S3. Result FENCING: a superseded claim (and a non-owner) can never commit.
  {
    const { db, svc, sender, receiver } = mk();
    await start(svc, sender, receiver, "SM-3");
    await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-3",
      revision: 1,
      originalText: "fenced",
      awaitFinal: true,
    });
    const doc = docFor(db, "SM-3");
    ok("S3b the authoritative translation is committed first", doc.translation.translatedText === "T:fenced");
    const stale = await svc.applyTranslation({
      sessionId: "SM-3",
      revision: 1,
      forState: "final",
      translatedText: "STALE OVERWRITE",
      status: "done",
      claim: "claim-from-a-superseded-worker",
    });
    ok("S3a a stale claim writes nothing", stale === null);
    ok("S3b2 the authoritative translation is untouched", doc.translation.translatedText === "T:fenced");

    // The OWNERSHIP fence is exercised while the session is still FINALIZING (the only state in
    // which an attempt may hold execution ownership).
    const p = gatedProvider();
    const b = mk({ translateText: p.translateText });
    await start(b.svc, b.sender, b.receiver, "SM-3b");
    void b.svc.finalizeSession({
      senderId: b.sender._id,
      sessionId: "SM-3b",
      revision: 1,
      originalText: "owned",
    });
    await delay(5);
    const bdoc = docFor(b.db, "SM-3b");
    const bclaim = bdoc.translation.claim;
    const owned = await b.svc.claimExecution({ sessionId: "SM-3b", owner: "owner-2" });
    ok(
      "S3c ownership can be re-assigned atomically while finalizing",
      Boolean(owned) && owned.translation.executionOwner === "owner-2"
    );
    const wrongOwner = await b.svc.applyTranslation({
      sessionId: "SM-3b",
      revision: 1,
      forState: "final",
      translatedText: "WRONG OWNER",
      status: "done",
      claim: bclaim,
      owner: "owner-1",
    });
    ok("S3d a non-owning attempt cannot commit (owner fence)", wrongOwner === null);
    ok("S3e the non-owner wrote no text", bdoc.translation.translatedText == null);
    const rightOwner = await b.svc.applyTranslation({
      sessionId: "SM-3b",
      revision: 1,
      forState: "final",
      translatedText: "T[hi]:owned",
      status: "done",
      claim: bclaim,
      owner: "owner-2",
    });
    ok(
      "S3f the owning attempt DOES commit (the fence is not just always-null)",
      Boolean(rightOwner) && rightOwner.liveState === LIVE_STATE.FINAL
    );
    p.release();
    await delay(10);
    ok(
      "S3g the released superseded attempt cannot overwrite the committed Final",
      docFor(b.db, "SM-3b").translation.translatedText === "T[hi]:owned"
    );
  }

  // S4. An INTERRUPTED session can never be finalized by a late provider result.
  {
    const p = gatedProvider();
    const { db, svc, sender, receiver } = mk({ translateText: p.translateText });
    await start(svc, sender, receiver, "SM-4");
    void svc.finalizeSession({ senderId: sender._id, sessionId: "SM-4", revision: 1, originalText: "interrupted" });
    await delay(5);
    const interrupted = await svc.interruptSession({ senderId: sender._id, sessionId: "SM-4" });
    ok("S4a finalizing can be interrupted", interrupted && interrupted.liveState === LIVE_STATE.INTERRUPTED);
    p.release();
    await delay(15);
    const doc = docFor(db, "SM-4");
    ok("S4b the late result did NOT commit", doc.translation.translatedText == null);
    ok("S4c the terminal state is authoritative", doc.liveState === LIVE_STATE.INTERRUPTED);
  }

  // S5. Provider failure: FAILED + safe code, no partial text, and the claim is replaced.
  {
    let attempt = 0;
    const { db, svc, sender, receiver } = mk({
      translateText: async () => {
        attempt += 1;
        const error = new Error("refused");
        error.code = attempt === 1 ? "provider_reasoning_leak" : "provider_empty";
        throw error;
      },
    });
    await start(svc, sender, receiver, "SM-5");
    const res = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-5",
      revision: 1,
      originalText: "bad output",
      awaitFinal: true,
    });
    const doc = docFor(db, "SM-5");
    ok("S5a the failure is terminal and safe", doc.liveState === LIVE_STATE.FAILED);
    ok("S5b the exact safe code is recorded", doc.translation.errorCode === "provider_reasoning_leak");
    ok("S5c NO partial text was stored", !doc.translation.translatedText);
    ok("S5d the failed revision is recorded for diagnostics", doc.translation.failedRevision === 1);
    ok("S5e the caller still receives the outcome (no throw)", res.outcome === "finalizing");
  }

  // S6. Abandoned finalization is recovered as a SAFE, RETRYABLE failure - never stuck.
  {
    const { db, svc, sender, receiver } = mk();
    await start(svc, sender, receiver, "SM-6-fresh");
    await start(svc, sender, receiver, "SM-6-stuck");
    await start(svc, sender, receiver, "SM-6-live");
    const stuck = docFor(db, "SM-6-stuck");
    const stale = docFor(db, "SM-6-live");
    // Simulate a worker/process that died after claiming the finalization.
    stuck.liveState = LIVE_STATE.FINALIZING;
    stuck.translation = { claim: "dead-worker", status: "pending" };
    stuck.updatedAt = new Date(Date.now() - 10 * 60 * 1000);
    // And a live session with no activity for the same period.
    stale.updatedAt = new Date(Date.now() - 10 * 60 * 1000);
    await svc.recoverStale({ maxIdleMs: 120000 });

    ok("S6a the abandoned finalization is settled (not stuck)", stuck.liveState === LIVE_STATE.FAILED);
    ok("S6b with a safe, explanatory code", stuck.translation.errorCode === "finalize_abandoned");
    ok("S6c no partial text was invented", !stuck.translation.translatedText);
    ok("S6d the stale live session is interrupted (existing rule preserved)", stale.liveState === LIVE_STATE.INTERRUPTED);
    ok("S6e a fresh session is left alone", docFor(db, "SM-6-fresh").liveState === LIVE_STATE.LIVE);
    // Recovery must be actionable: the recovered message can be retried.
    const retried = await svc.retryTranslation({
      senderId: sender._id,
      sessionId: "SM-6-stuck",
      awaitFinal: true,
    });
    ok("S6f the recovered message is retryable", retried.outcome === "finalizing");
    ok("S6g the retry reached FINAL", docFor(db, "SM-6-stuck").liveState === LIVE_STATE.FINAL);
  }

  // S7. Monotonic guards: an out-of-order snapshot and a post-final segment are refused.
  {
    const { db, svc, sender, receiver } = mk();
    await start(svc, sender, receiver, "SM-7");
    await svc.applySnapshot({ senderId: sender._id, sessionId: "SM-7", revision: 2, originalText: "newer" });
    const older = await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SM-7",
      revision: 1,
      originalText: "older",
    });
    ok("S7a an older snapshot is refused", older.outcome === "stale");
    ok("S7b the transcript did not regress", docFor(db, "SM-7").transcript.originalText === "newer");
    // A re-submitted identical revision is idempotent, not a conflict.
    const same = await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SM-7",
      revision: 2,
      originalText: "newer",
    });
    ok("S7c a re-submitted identical snapshot is idempotent", same.outcome === "idempotent");
    const conflicting = await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SM-7",
      revision: 2,
      originalText: "different text for the same revision",
    });
    ok("S7d a conflicting same-revision snapshot is a conflict", conflicting.outcome === "conflict");

    await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-7",
      revision: 3,
      originalText: "newer",
      awaitFinal: true,
    });
    const lateSegment = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SM-7",
      index: 0,
      text: "late sentence",
      revision: 4,
    });
    ok("S7e a segment arriving after Final is refused", lateSegment.outcome === "not_live");
    const latePreview = await svc.applyPreview({
      senderId: sender._id,
      sessionId: "SM-7",
      revision: 5,
      provisionalText: "late hypothesis",
    });
    ok("S7f a preview arriving after Final is refused", latePreview.outcome === "not_live");
    ok("S7g the Final state is untouched", docFor(db, "SM-7").liveState === LIVE_STATE.FINAL);
  }

  // S8. Finalization never loses accepted speech: an EMPTY finalize body uses the stored
  // transcript (the gateway submits every revision, so an empty body is legitimate).
  {
    const { db, svc, sender, receiver, calls } = mk();
    await start(svc, sender, receiver, "SM-8");
    await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SM-8",
      revision: 1,
      originalText: "already accepted speech",
    });
    await delay(5);
    const res = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-8",
      revision: 2,
      originalText: "",
      awaitFinal: true,
    });
    const doc = docFor(db, "SM-8");
    ok("S8a an empty finalize keeps the accepted transcript", doc.transcript.originalText === "already accepted speech");
    ok("S8b the final translation used that transcript", calls.at(-1).text === "already accepted speech");
    ok("S8c the message is Final (not cancelled)", res.outcome === "finalizing" && doc.liveState === LIVE_STATE.FINAL);
  }

  // S9. A no-speech finalize is an explicit CANCELLED outcome and calls NO provider.
  {
    const { db, svc, sender, receiver, calls } = mk();
    await start(svc, sender, receiver, "SM-9");
    const res = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SM-9",
      revision: 1,
      originalText: "",
      awaitFinal: true,
    });
    const doc = docFor(db, "SM-9");
    ok("S9a the outcome is an explicit cancellation", res.outcome === "cancelled");
    ok("S9b no provider call was made", calls.length === 0);
    ok("S9c the reason is recorded", doc.cancelledReason === "no_speech");
    ok("S9d there is no fake translated text", !doc.translation.translatedText);
  }
};

main()
  .then(() => {
    console.log(out.join("\n"));
    console.log(`SUMMARY live.state-machine (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
    process.exitCode = fail ? 1 : 0;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });



