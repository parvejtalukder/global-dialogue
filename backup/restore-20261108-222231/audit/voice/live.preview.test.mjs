// PROVISIONAL LIVE PREVIEW + COMMITTED SENTENCES (MOCKED db/provider/io).
//
// Proves the receiver sees TRANSLATED text WHILE the sender is still speaking, even
// when NO stable (`isFinal`) result has arrived yet — i.e. the preview layer does not
// require isFinal or Stop. It also proves the two layers stay separate: a provisional
// result can never masquerade as confirmed recognition, a committed sentence clears
// the overlapping provisional text, and Final supersedes everything.
import { ObjectId } from "mongodb";
import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE, PREVIEW_MAX_TEXT } from "../../src/lib/server/live.js";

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
    (async (text, src, tgt, options = {}) => {
      calls.push({ text, mode: options.mode || "", context: options.context || "" });
      return `T[${tgt}]:${text}`;
    });
  const svc = createLiveService({ getDB: async () => db, translateText, getIO: () => null, now: () => new Date() });
  return { db, svc, calls, sender: { _id: new ObjectId() }, receiverId: new ObjectId().toString() };
};
const doc = (db) => db.collection("messages").docs[0];
const start = (svc, sender, receiverId, sessionId) =>
  svc.startSession({ sender, receiverId, sessionId, senderLanguage: "bn", receiverLanguage: "en" });

  // ---- P1: a preview is translated WHILE LIVE, and is never the confirmed text ---
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-1");
    const r = await svc.applyPreview({
      senderId: sender._id,
      sessionId: "SP-1",
      revision: 1,
      provisionalText: "আমি ভা", // UNSTABLE tail: no isFinal, no punctuation, no Stop
    });
    await delay(10);
    const d = doc(db);
    ok("P1 the preview is accepted while the session is still LIVE", r.outcome === "accepted");
    ok("P1 the receiver can READ a translation of the unstable tail", d.preview?.translatedText === "T[en]:আমি ভা");
    ok("P1 the provisional result NEVER becomes the confirmed translation", d.translation.translatedText === null);
    ok("P1 no committed sentence exists yet (the two layers are separate)", !d.segments?.length);
    ok("P1 the session is still live", d.liveState === LIVE_STATE.LIVE);
    ok("P1 exactly one provider call carried the provisional text", calls.length === 1 && calls[0].text === "আমি ভা");
    ok("P1 the provider was asked for a PREVIEW (unstable) translation", calls[0].mode === "preview");
    ok("P1 the source transcript is still empty (nothing promoted to confirmed)", d.transcript.originalText === "");
  }

  // ---- P2: a NEW hypothesis REPLACES the provisional portion (single slot) ------
  {
    const { svc, db, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-2");
    await svc.applyPreview({ senderId: sender._id, sessionId: "SP-2", revision: 1, provisionalText: "আমি ভালো" });
    await delay(10);
    await svc.applyPreview({ senderId: sender._id, sessionId: "SP-2", revision: 2, provisionalText: "আমি ভালো আছি" });
    await delay(10);
    const d = doc(db);
    ok("P2 the provisional slot is ONE object, never an array of drafts", !Array.isArray(d.preview));
    ok("P2 the newest source text replaced the draft", d.preview.sourceText === "আমি ভালো আছি");
    ok("P2 the newest translation replaced the draft", d.preview.translatedText === "T[en]:আমি ভালো আছি");
    ok("P2 the newest hypothesis revision is recorded", d.preview.provisionalRevision === 2);
  }

  // ---- P3: an OBSOLETE hypothesis is rejected atomically ------------------------
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-3");
    await svc.applyPreview({ senderId: sender._id, sessionId: "SP-3", revision: 3, provisionalText: "নতুন ড্রাফট" });
    await delay(10);

  // ---- P4: a LATE provisional TRANSLATION cannot regress the text ---------------
  {
    const { svc, db, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-4");
    await svc.applyPreview({ senderId: sender._id, sessionId: "SP-4", revision: 5, provisionalText: "সর্বশেষ" });
    await delay(10);
    const late = await svc.applyTranslation({
      sessionId: "SP-4",
      revision: 4, // an OLDER hypothesis id
      forState: "preview",
      translatedText: "T[en]:পুরনো ফলাফল",
      status: "done",
    });
    ok("P4 a slow preview result for an older hypothesis is dropped", late === null);
    ok("P4 the displayed provisional text is still the newest", doc(db).preview.translatedText === "T[en]:সর্বশেষ");
  }

  // ---- P5: a COMMITTED sentence clears the overlapping provisional text ---------
  {
    const { svc, db, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-5");
    await svc.applyPreview({ senderId: sender._id, sessionId: "SP-5", revision: 1, provisionalText: "আমি ভালো আছি" });
    await delay(10);
    ok("P5 a preview exists before the sentence stabilises", Boolean(doc(db).preview));
    const seg = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SP-5",
      index: 0,
      revision: 1,
      text: "আমি ভালো আছি।",
      context: "",
    });
    await delay(10);
    const d = doc(db);
    ok(
      "P5 the stable sentence is committed",
      seg.outcome === "done" && d.segments[0].translatedText === "T[en]:আমি ভালো আছি।"
    );
    ok("P5 the provisional preview was CLEARED (no duplicated words / job)", d.preview === null);
  }

  // ---- P6: Final supersedes the provisional preview ----------------------------
  {
    const { svc, db, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-6");
    await svc.applyPreview({ senderId: sender._id, sessionId: "SP-6", revision: 1, provisionalText: "আমি ভালো" });
    await delay(10);
    await svc.finalizeSession({ senderId: sender._id, sessionId: "SP-6", revision: 1, originalText: "আমি ভালো আছি।" });
    await delay(10);
    const d = doc(db);
    ok("P6 Final supersedes the provisional preview (slot cleared)", d.preview === null);
    ok(
      "P6 the authoritative final translation is chosen",
      d.translation.forState === "final" && d.liveState === LIVE_STATE.FINAL
    );
    ok("P6 the final translation is readable", d.translation.translatedText === "T[en]:আমি ভালো আছি।");
  }

    const stale = await svc.applyPreview({ senderId: sender._id, sessionId: "SP-3", revision: 2, provisionalText: "পুরনো ড্রাফট" });
    await delay(10);
    ok("P3 an out-of-order hypothesis is rejected", stale.outcome === "stale");
    ok("P3 the newer draft was NOT regressed", doc(db).preview.sourceText === "নতুন ড্রাফট");
    ok("P3 no extra provider call happened for the obsolete draft", calls.filter((c) => c.text === "পুরনো ড্রাফট").length === 0);
  }

const main = async () => {

  // ---- P7: INTERIM-ONLY stop preserves the hypothesis as unconfirmed -----------
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-7");
    await svc.applyPreview({ senderId: sender._id, sessionId: "SP-7", revision: 1, provisionalText: "আমি সম্ভবত" });
    await delay(10);
    const before = calls.length;
    const r = await svc.finalizeSession({ senderId: sender._id, sessionId: "SP-7", revision: 1, originalText: "" });
    await delay(10);
    const d = doc(db);
    ok(
      "P7 an interim-only recording is cancelled, not failed",
      r.outcome === "cancelled_interim_only" && d.liveState === LIVE_STATE.CANCELLED
    );
    ok("P7 the reason distinguishes interim-only from true no-speech", d.cancelledReason === "interim_only");
    ok(
      "P7 the hypothesis is kept as UNCONFIRMED (never presented as confirmed)",
      d.preview?.status === "unconfirmed" && Boolean(d.preview.translatedText)
    );
    ok("P7 the confirmed translation is still empty", d.translation.translatedText === null);
    ok("P7 the provider was NEVER asked to translate it as a final transcript", calls.length === before);
  }

  // ---- P8: true no-speech (no hypothesis at all) stays a clean cancellation ----
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-8");
    const r = await svc.finalizeSession({ senderId: sender._id, sessionId: "SP-8", revision: 1, originalText: "" });
    await delay(10);
    const d = doc(db);
    ok("P8 no-speech is cancelled with the no_speech reason", r.outcome === "cancelled" && d.cancelledReason === "no_speech");
    ok("P8 there is no preview and NO provider call", d.preview === null && calls.length === 0);
  }

  // ---- P9: preview stops once the session is no longer live --------------------
  {
    const { svc, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-9");
    await svc.finalizeSession({ senderId: sender._id, sessionId: "SP-9", revision: 1, originalText: "শেষ।" });
    await delay(10);
    const r = await svc.applyPreview({ senderId: sender._id, sessionId: "SP-9", revision: 9, provisionalText: "দেরিতে আসা" });
    ok("P9 a preview arriving after Final is refused (not_live)", r.outcome === "not_live");
  }

  // ---- P10: provider work is BOUNDED per preview -------------------------------
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-10");
    await svc.applyPreview({
      senderId: sender._id,
      sessionId: "SP-10",
      revision: 1,
      provisionalText: "ক".repeat(1000),
    });
    await delay(10);
    ok(
      "P10 a runaway hypothesis is truncated to the bounded maximum",
      doc(db).preview.sourceText.length === PREVIEW_MAX_TEXT && calls[0].text.length === PREVIEW_MAX_TEXT
    );
  }

  // ---- P11: ONE coordinated scheduling path, ONE active translation ------------
  {
    let active = 0;
    let maxActive = 0;
    const seen = [];
    const { svc, sender, receiverId } = mk({
      translate: async (text) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        seen.push(text);
        await delay(5);
        active -= 1;
        return `T:${text}`;
      },
    });
    await start(svc, sender, receiverId, "SP-11");
    // A provisional draft AND a committed sentence submitted back to back.
    const p = svc.applyPreview({ senderId: sender._id, sessionId: "SP-11", revision: 1, provisionalText: "ড্রাফট" });
    const s = svc.applySegment({ senderId: sender._id, sessionId: "SP-11", index: 0, revision: 1, text: "বাক্য।", context: "" });
    const [pr, sr] = await Promise.all([p, s]);
    ok("P11 both submissions succeed", pr.outcome === "accepted" && sr.outcome === "done");
    ok("P11 the provider never ran two translations at once (one path)", maxActive === 1);
    ok(
      "P11 each text was translated exactly once (no duplicated jobs)",
      seen.filter((t) => t === "ড্রাফট").length === 1 && seen.filter((t) => t === "বাক্য।").length === 1
    );
  }


  // ---- P12: INTERIM-ONLY via the CURRENT field must NOT be "No speech detected" ----
  // (Regression: the guard still looked at the legacy `preview.sourceText`, so real
  // speech that never became `isFinal` was reported as no speech and its translation was
  // DELETED.)
  {
    const { svc, db, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-12");
    await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SP-12",
      revision: 1,
      originalText: "", // the engine never produced a stable result
      provisionalText: "আমি বলছি", // ...but the user WAS speaking
    });
    await delay(10);
    ok(
      "P12 the live translation of the unstable speech is readable while talking",
      doc(db).translation.translatedText === "T[en]:আমি বলছি"
    );
    const r = await svc.finalizeSession({ senderId: sender._id, sessionId: "SP-12", revision: 2, originalText: "" });
    await delay(10);
    const d = doc(db);
    ok("P12 Stop does NOT report 'no speech' for interim-only speech", r.outcome === "cancelled_interim_only");
    ok("P12 the reason is interim_only (not no_speech)", d.cancelledReason === "interim_only");
    ok("P12 the readable live translation is PRESERVED", d.translation.translatedText === "T[en]:আমি বলছি");
    ok("P12 it is marked UNCONFIRMED for the UI", d.translation.unconfirmed === true);
    ok("P12 the hypothesis is kept on the record", d.transcript.provisionalText === "আমি বলছি");
  }

  // ---- P13: a hypothesis supplied at Stop is honoured even if no snapshot landed ----
  {
    const { svc, db, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-13");
    const r = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "SP-13",
      revision: 1,
      originalText: "",
      provisionalText: "শেষ কথাটা",
    });
    await delay(10);
    ok("P13 a hypothesis delivered with Stop is preserved as unconfirmed", r.outcome === "cancelled_interim_only");
    ok("P13 and is stored on the record", doc(db).transcript.provisionalText === "শেষ কথাটা");
    ok("P13 no false no-speech reason is recorded", doc(db).cancelledReason === "interim_only");
  }

  // ---- P14: a GENUINELY empty recording still reports no speech -------------------
  {
    const { svc, db, calls, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-14");
    const r = await svc.finalizeSession({ senderId: sender._id, sessionId: "SP-14", revision: 1, originalText: "" });
    await delay(10);
    ok("P14 a truly empty recording is still no_speech", r.outcome === "cancelled" && db && doc(db).cancelledReason === "no_speech");
    ok("P14 and no provider call was made", calls.length === 0);
  }

  // ---- P15: a real Final clears the leftover hypothesis --------------------------
  {
    const { svc, db, sender, receiverId } = mk();
    await start(svc, sender, receiverId, "SP-15");
    await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SP-15",
      revision: 1,
      originalText: "",
      provisionalText: "চলতি বাক্য",
    });
    await delay(10);
    await svc.finalizeSession({ senderId: sender._id, sessionId: "SP-15", revision: 2, originalText: "আমি বলছি।" });
    await delay(10);
    const d = doc(db);
    ok("P15 the Final keeps the confirmed transcript", d.transcript.originalText === "আমি বলছি।");
    ok("P15 the leftover hypothesis is cleared", d.transcript.provisionalText === "");
    ok("P15 the final translation is authoritative", d.liveState === LIVE_STATE.FINAL);
  }


  console.log(out.join("\n"));
  console.log(`SUMMARY live.preview (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

main();

