// Vercel/serverless durability of the FINAL translation (MOCKED db/provider).
// `awaitFinal` must persist the terminal result WITHIN the request so a frozen
// function cannot lose it; without it the (existing) background behavior is kept.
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

const mk = ({ translate } = {}) => {
  const db = createMockDB();
  const calls = [];
  const translateText =
    translate ||
    (async (text) => {
      calls.push(text);
      return `T:${text}`;
    });
  const svc = createLiveService({
    getDB: async () => db,
    translateText,
    getIO: () => null,
    now: () => new Date(),
  });
  return { db, svc, calls, sender: { _id: new ObjectId() }, receiverId: new ObjectId().toString() };
};

const docFor = (db, sessionId) => db.collection("messages").docs.find((d) => d.sessionId === sessionId);

const main = async () => {
  // A. awaitFinal completes the FINAL translation WITHIN the call (no prior work).
  {
    const { svc, sender, receiverId, calls } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "F-A", senderLanguage: "en", receiverLanguage: "bn" });
    const res = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "F-A",
      revision: 1,
      originalText: "hello world",
      awaitFinal: true,
    });
    ok("awaitFinal keeps the outcome 'finalizing'", res.outcome === "finalizing");
    ok("awaitFinal persisted a FINAL state before returning (serverless-safe)", res.doc.liveState === LIVE_STATE.FINAL);
    ok("awaitFinal persisted the translated text", res.doc.translation?.status === "done" && res.doc.translation?.translatedText === "T:hello world");
    ok("the provider was called exactly once for the final", calls.length === 1 && calls[0] === "hello world");
  }

  // A2. awaitFinal ALSO drains when a live translation is already in flight.
  {
    const { svc, sender, receiverId, db } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "F-A2", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "F-A2", revision: 1, originalText: "live text" });
    const res = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "F-A2",
      revision: 2,
      originalText: "final text",
      awaitFinal: true,
    });
    ok(
      "awaitFinal drains an in-flight live translation too",
      res.doc.liveState === LIVE_STATE.FINAL && res.doc.translation?.translatedText === "T:final text"
    );
    ok("the terminal state is persisted in the document", docFor(db, "F-A2")?.liveState === LIVE_STATE.FINAL);
  }

  // B. WITHOUT awaitFinal the pre-existing background behavior is unchanged.
  {
    const { svc, sender, receiverId, db } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "F-B", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "F-B", revision: 1, originalText: "hi" });
    const res = await svc.finalizeSession({ senderId: sender._id, sessionId: "F-B", revision: 2, originalText: "hi there" });
    ok("without awaitFinal the doc is still FINALIZING when returned", res.doc.liveState === LIVE_STATE.FINALIZING);
    await delay(40);
    ok("the translation still completes in the background", docFor(db, "F-B")?.liveState === LIVE_STATE.FINAL);
  }

  // C. A failing provider with awaitFinal does NOT throw and is marked failed
  //    (isolated + recoverable), never left silently pending.
  {
    const { svc, sender, receiverId } = mk({
      translate: async () => {
        const e = new Error("provider boom");
        e.code = "provider_error";
        throw e;
      },
    });
    await svc.startSession({ sender, receiverId, sessionId: "F-C", senderLanguage: "en", receiverLanguage: "bn" });
    await svc.applySnapshot({ senderId: sender._id, sessionId: "F-C", revision: 1, originalText: "x" });
    const res = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "F-C",
      revision: 2,
      originalText: "y",
      awaitFinal: true,
    });
    ok("a failed awaited final does not throw", res.outcome === "finalizing");
    ok("a failed awaited final is marked FAILED (retryable), not pending", res.doc.liveState === LIVE_STATE.FAILED);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY voice.finalize: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();
