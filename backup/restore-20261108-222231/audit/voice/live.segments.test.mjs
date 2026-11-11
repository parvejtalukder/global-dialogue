// PROGRESSIVE per-sentence live translation (MOCKED db/provider/io).
// Proves sentence 1 is translated and readable while sentence 2 has NOT been sent
// yet — i.e. without waiting for Stop or for the transcript to complete.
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

const mk = ({ translate } = {}) => {
  const db = createMockDB();
  const calls = [];
  const translateText =
    translate ||
    (async (text, src, tgt, options = {}) => {
      calls.push({ text, src, tgt, context: options.context || "" });
      return `T[${tgt}]:${text}`;
    });
  const svc = createLiveService({ getDB: async () => db, translateText, getIO: () => null, now: () => new Date() });
  return { db, svc, calls, sender: { _id: new ObjectId() }, receiverId: new ObjectId().toString() };
};

const doc = (db) => db.collection("messages").docs[0];
const seg = (db, i) => doc(db)?.segments?.[i];

const main = async () => {
  // ---- 1. sentence 1 translated while sentence 2 is not yet sent ----------
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "SG-1", senderLanguage: "bn", receiverLanguage: "en" });

    const r1 = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SG-1",
      index: 0,
      revision: 1,
      text: "আমি ভালো আছি।",
      context: "",
    });
    ok("the FIRST sentence is translated immediately (no Stop needed)", r1.outcome === "done");
    ok("its translation is stored on its own segment", seg(db, 0)?.translatedText === "T[en]:আমি ভালো আছি।");
    ok("only ONE provider call has happened so far", calls.length === 1);
    ok("the session is still LIVE (receiver can already read sentence 1)", doc(db).liveState === LIVE_STATE.LIVE);
    ok("no second segment exists yet", !seg(db, 1));

    const r2 = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SG-1",
      index: 1,
      revision: 2,
      text: "তুমি কেমন আছো?",
      context: "আমি ভালো আছি।",
    });
    ok(
      "the SECOND sentence is translated separately",
      r2.outcome === "done" && seg(db, 1)?.translatedText === "T[en]:তুমি কেমন আছো?"
    );
    ok("the second call carried bounded prior context", calls[1]?.context === "আমি ভালো আছি।");
    ok("sentence 1 was NOT retranslated", calls.filter((c) => c.text === "আমি ভালো আছি।").length === 1);
    ok("segments keep their order and indices", seg(db, 0).index === 0 && seg(db, 1).index === 1);
  }

  // ---- 2. duplicate delivery is idempotent (no duplicate text / call) -----
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "SG-2", senderLanguage: "bn", receiverLanguage: "en" });
    await svc.applySegment({ senderId: sender._id, sessionId: "SG-2", index: 0, revision: 1, text: "hello." });
    const dup = await svc.applySegment({ senderId: sender._id, sessionId: "SG-2", index: 0, revision: 1, text: "hello." });
    ok("a duplicate delivery is idempotent", dup.outcome === "idempotent");
    ok("the duplicate did NOT call the provider again", calls.length === 1);
    ok("the duplicate did NOT overwrite the translation", seg(db, 0)?.translatedText === "T[en]:hello.");
  }

  // ---- 3. a NEW revision for the same index replaces the text -------------
  {
    const { svc, db, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "SG-3", senderLanguage: "bn", receiverLanguage: "en" });
    await svc.applySegment({ senderId: sender._id, sessionId: "SG-3", index: 0, revision: 1, text: "hello wor" });
    const again = await svc.applySegment({ senderId: sender._id, sessionId: "SG-3", index: 0, revision: 2, text: "hello world." });
    ok("a newer revision is accepted (refinement)", again.outcome === "done");
    ok("the newer text replaced the older one in the SAME segment", seg(db, 0)?.originalText === "hello world.");
    ok("the newer translation replaced the older one", seg(db, 0)?.translatedText === "T[en]:hello world.");
    ok("no extra segment was created", doc(db).segments.length === 1);
  }

  // ---- 4. a late segment result can NOT settle after finalization ---------
  {
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const { svc, db, sender, receiverId } = mk({
      translate: async (text) => {
        await gate;
        return `LATE:${text}`;
      },
    });
    await svc.startSession({ sender, receiverId, sessionId: "SG-4", senderLanguage: "bn", receiverLanguage: "en" });
    const pending = svc.applySegment({ senderId: sender._id, sessionId: "SG-4", index: 0, revision: 1, text: "first." });
    await svc.finalizeSession({ senderId: sender._id, sessionId: "SG-4", revision: 2, originalText: "first." });
    release();
    const late = await pending;
    ok("a late segment result is reported superseded", late.outcome === "superseded");
    ok("the late result did NOT write a segment translation", seg(db, 0)?.translatedText == null);
    ok("finalization state is preserved", doc(db).liveState !== LIVE_STATE.LIVE);
  }

  // ---- 5. one segment failing does not affect the others ------------------
  {
    const { svc, db, sender, receiverId } = mk({
      translate: async (text) => {
        if (text.includes("boom")) {
          const e = new Error("provider boom");
          e.code = "provider_error";
          throw e;
        }
        return `T:${text}`;
      },
    });
    await svc.startSession({ sender, receiverId, sessionId: "SG-5", senderLanguage: "bn", receiverLanguage: "en" });
    const bad = await svc.applySegment({ senderId: sender._id, sessionId: "SG-5", index: 0, revision: 1, text: "boom." });
    const good = await svc.applySegment({ senderId: sender._id, sessionId: "SG-5", index: 1, revision: 2, text: "fine." });
    ok("a failing segment is isolated", bad.outcome === "failed" && seg(db, 0)?.status === "failed");
    ok("the failure records an error code", Boolean(seg(db, 0)?.errorCode));
    ok("the NEXT segment still translates", good.outcome === "done" && seg(db, 1)?.translatedText === "T:fine.");
  }

  // ---- 6. guards ---------------------------------------------------------
  {
    const { svc, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "SG-6", senderLanguage: "bn", receiverLanguage: "en" });
    ok(
      "empty segment text is rejected",
      (await svc.applySegment({ senderId: sender._id, sessionId: "SG-6", index: 0, revision: 1, text: "   " })).outcome === "empty"
    );
    ok(
      "an invalid index is rejected",
      (await svc.applySegment({ senderId: sender._id, sessionId: "SG-6", index: 1000, revision: 1, text: "x" })).outcome === "bad_index"
    );
    ok(
      "a wrong sender is forbidden",
      (await svc.applySegment({ senderId: new ObjectId(), sessionId: "SG-6", index: 0, revision: 1, text: "x" })).outcome === "forbidden"
    );

    await svc.interruptSession({ senderId: sender._id, sessionId: "SG-6" });
    ok(
      "a segment after interruption is refused (never continues)",
      (await svc.applySegment({ senderId: sender._id, sessionId: "SG-6", index: 0, revision: 1, text: "x" })).outcome === "not_live"
    );
  }

  // ---- 7. NO-SPEECH: an empty recording is cancelled WITHOUT a provider call --
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "SG-7", senderLanguage: "bn", receiverLanguage: "en" });
    const res = await svc.finalizeSession({ senderId: sender._id, sessionId: "SG-7", revision: 1, originalText: "   " });
    ok("an empty recording is CANCELLED (explicit no-speech)", res.outcome === "cancelled");
    ok("the cancelled session is terminal (never a fake 'Listening…')", doc(db).liveState === LIVE_STATE.CANCELLED);
    ok("NO provider call was made for an empty recording", calls.length === 0);
    ok("no fake translation was stored", !doc(db).translation.translatedText);
  }

  // ---- 8. serverVersion advances atomically on relevant writes ------------
  {
    const { svc, db, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "SG-8", senderLanguage: "bn", receiverLanguage: "en" });
    const v0 = doc(db).serverVersion || 0;
    await svc.applySegment({ senderId: sender._id, sessionId: "SG-8", index: 0, revision: 1, text: "one." });
    const v1 = doc(db).serverVersion;
    await svc.applyTranslation({ sessionId: "SG-8", revision: 1, forState: "live", translatedText: "T", status: "done" });
    const v2 = doc(db).serverVersion;
    ok("serverVersion advances on a segment write", v1 > v0);
    ok("serverVersion advances on a translation write", v2 > v1);
  }

  // ---- 9. QUEUE mode: segments never call the provider directly -----------
  {
    process.env.TRANSLATION_QUEUE = "1";
    const { svc, db, calls, sender, receiverId } = mk();
    await svc.startSession({ sender, receiverId, sessionId: "SG-9", senderLanguage: "bn", receiverLanguage: "en" });
    const res = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SG-9",
      index: 0,
      revision: 1,
      text: "queued sentence.",
    });
    const outcome = res.outcome;
    delete process.env.TRANSLATION_QUEUE;
    ok("queue mode does NOT make a direct provider call", calls.length === 0);
    ok("the segment follows the configured execution path (queued, not bypassed)", outcome === "queued");
    ok("the app process wrote no translation", !seg(db, 0)?.translatedText);
  }

  console.log(out.join("\n"));
  console.log(`SUMMARY voice.segments: N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

