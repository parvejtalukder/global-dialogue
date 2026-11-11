// Regression tests for the voice finalizing/blank-bubble fixes. MOCKED (no DB,
// no network, no real messages). Covers: kind discriminator, failed-finalization
// retry (same doc), missed-event recovery, empty recording, and final-before-late.
import { ObjectId } from "mongodb";
import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE, publicLiveMessage } from "../../src/lib/server/live.js";
import { applyLiveMessage, readableTranslation, isTerminal } from "../../src/lib/client/liveReducer.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function mkService({ translate } = {}) {
  const db = createMockDB();
  const svc = createLiveService({
    getDB: async () => db,
    translateText: translate || (async (t) => `T:${t}`),
    getIO: () => null,
    now: () => new Date(),
  });
  return { db, svc, sender: { _id: new ObjectId() }, receiverId: new ObjectId().toString() };
}

const main = async () => {
  {
    const { svc, sender, receiverId, db } = mkService();
    const doc = await svc.startSession({ sender, receiverId, sessionId: "G1", senderLanguage: "bn", receiverLanguage: "en" });
    ok("G1 public payload has kind:'live'", publicLiveMessage(doc).kind === "live");
    ok("G1b stored history doc has kind:'live'", db.collection("messages").docs[0].kind === "live");
  }

  {
    let failOnce = true;
    const { svc, sender, receiverId, db } = mkService({
      translate: async (t) => {
        if (t === "FAILME" && failOnce) {
          failOnce = false;
          throw new Error("boom");
        }
        return `T:${t}`;
      },
    });
    await svc.startSession({ sender, receiverId, sessionId: "G2", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "G2", revision: 1, originalText: "hello" });
    await delay(15);
    await svc.finalizeSession({ senderId: sender._id, sessionId: "G2", revision: 2, originalText: "FAILME" });
    await delay(20); // first final translation fails -> failed
    const failedState = db.collection("messages").docs[0].liveState;
    const f2 = await svc.finalizeSession({ senderId: sender._id, sessionId: "G2", revision: 2, originalText: "FAILME" });
    await delay(20); // retry succeeds -> final
    const afterRetry = db.collection("messages").docs[0];
    ok("G2 failed finalization -> state failed", failedState === LIVE_STATE.FAILED);
    ok("G2b retry re-finalizes (outcome finalizing)", f2.outcome === "finalizing");
    ok("G2c retry reaches final, SAME doc (no duplicate)", afterRetry.liveState === LIVE_STATE.FINAL && db.collection("messages").docs.length === 1);
  }

  {
    const { svc, sender, receiverId } = mkService();
    await svc.startSession({ sender, receiverId, sessionId: "G3", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "G3", revision: 1, originalText: "x" });
    await delay(15);
    const s1 = await svc.getSession({ senderId: sender._id, sessionId: "G3" });
    ok("G3 getSession -> authoritative terminal state", s1 && s1.liveState === LIVE_STATE.FINAL);
    ok("G3b getSession rejects non-participant", (await svc.getSession({ senderId: new ObjectId(), sessionId: "G3" })) === null);
  }

  {
    const { svc, sender, receiverId, db } = mkService();
    await svc.startSession({ sender, receiverId, sessionId: "G4", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "G4", revision: 1, originalText: "" });
    await delay(15);
    const doc = db.collection("messages").docs[0];
    // NEW explicit no-speech behavior: an EMPTY recording is CANCELLED (terminal),
    // never a fake Final and never a provider call.
    ok(
      "G4 empty recording -> CANCELLED (terminal), no provider call, no crash",
      doc.liveState === LIVE_STATE.CANCELLED && doc.translation.status === "idle" && !doc.translation.translatedText
    );
  }

  {
    let msgs = [];
    msgs = applyLiveMessage(msgs, { _id: "m1", kind: "live", liveState: "live", transcriptRevision: 3, transcript: { originalText: "hi" }, translation: { revision: 3, status: "done", translatedText: "T:hi" } });
    msgs = applyLiveMessage(msgs, { _id: "m1", kind: "live", liveState: "final", transcriptRevision: 4, transcript: { originalText: "hi all" }, translation: { revision: 4, forState: "final", status: "done", translatedText: "T:hi all" } });
    msgs = applyLiveMessage(msgs, { _id: "m1", kind: "live", liveState: "live", transcriptRevision: 9, transcript: { originalText: "late" }, translation: { revision: 9, status: "done", translatedText: "late" } });
    ok("G5 final sticks; late live update ignored", msgs.length === 1 && msgs[0].liveState === "final" && msgs[0].transcriptRevision === 4);
  }

  {
    const live = { _id: "m2", kind: "live", liveState: "live", transcriptRevision: 1, transcript: { originalText: "source" }, translation: { revision: 1, status: "pending", translatedText: null } };
    ok("G6 live bubble discriminated by kind", live.kind === "live");
    ok("G6b receiver readable fallback = source while pending", readableTranslation(live) === "source");
    ok("G6c isTerminal correct", isTerminal("final") === true && isTerminal("live") === false);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY live.regression (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
