// PART 2 (a) - DURABLE TRANSLATION TARGET: the recipient's CURRENT preferred language.
//
// The FINAL translation must target the language the RECIPIENT reads now (fetched from the
// database at finalization time), not a snapshot taken when the sender pressed the mic. The
// resolved target is persisted in the SAME atomic transition, so a retry - or a queued worker
// replaying the document - uses exactly the language the request used.
//
// Run: node audit/voice/live.target-language.test.mjs
import { ObjectId } from "mongodb";
import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE } from "../../src/lib/server/live.js";
import { processIntent } from "../../src/lib/queue/worker-core.js";
import { INTENT, JOB_KIND } from "../../src/lib/queue/intents.js";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// A service with a capturing provider and an optional seeded `users` document.
const mk = ({ translate, userLanguage = "hi", seedUser = true } = {}) => {
  const db = createMockDB();
  const receiverId = new ObjectId();
  if (seedUser && userLanguage) {
    db.collection("users").docs.push({ _id: receiverId, language: userLanguage });
  }
  const calls = [];
  const translateText =
    translate ||
    (async (text, source, target, options) => {
      calls.push({ text, source, target, options });
      return `T[${target}]:${text}`;
    });
  const svc = createLiveService({
    getDB: async () => db,
    translateText,
    getIO: () => null,
    now: () => new Date(),
  });
  return { db, svc, calls, receiverId, sender: { _id: new ObjectId() } };
};

const docFor = (db, sessionId) => db.collection("messages").docs.find((d) => d.sessionId === sessionId);
const setUserLanguage = (db, receiverId, language) => {
  const user = db.collection("users").docs.find((u) => String(u._id) === String(receiverId));
  if (user) user.language = language;
};

const main = async () => {
  // L1. The final translation targets the RECIPIENT'S CURRENT language, not the snapshot.
  {
    const { svc, sender, receiverId, db, calls } = mk({ userLanguage: "hi" });
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "TL-1",
      senderLanguage: "bn",
      receiverLanguage: "bn", // snapshot taken when the session started
    });
    const res = await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "TL-1",
      revision: 1,
      originalText: "আমি ভালো আছি",
      awaitFinal: true,
    });
    const doc = docFor(db, "TL-1");
    ok("L1a the final translation used the recipient's CURRENT language", calls.at(-1).target === "hi");
    ok("L1b the source language is carried through", calls.at(-1).source === "bn");
    ok("L1c the resolved target is persisted on the message", doc.translation.targetLanguage === "hi");
    ok("L1d the resolved source is persisted too", doc.translation.sourceLanguage === "bn");
    ok("L1e the resolution source is recorded for diagnostics", doc.translation.targetResolvedFrom === "profile");
    ok("L1f the session snapshot is NOT rewritten (recognition-time fact)", doc.transcript.receiverLanguage === "bn");
    ok("L1g the translated text was stored", res.doc.translation.translatedText === "T[hi]:আমি ভালো আছি");
  }

  // L2. No user record -> the session snapshot is used (never a crash, never an empty target).
  {
    const { svc, sender, receiverId, db, calls } = mk({ seedUser: false });
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "TL-2",
      senderLanguage: "en",
      receiverLanguage: "bn",
    });
    await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "TL-2",
      revision: 1,
      originalText: "hello",
      awaitFinal: true,
    });
    const doc = docFor(db, "TL-2");
    ok("L2a a missing user falls back to the snapshot", calls.at(-1).target === "bn");
    ok("L2b the fallback is recorded as such", doc.translation.targetResolvedFrom === "session_snapshot");
    ok("L2c the message still reached FINAL", doc.liveState === LIVE_STATE.FINAL);
  }

  // L3. A failing user lookup must NEVER block the handoff.
  {
    const db = createMockDB();
    const receiverId = new ObjectId();
    const calls = [];
    const svc = createLiveService({
      getDB: async () => db,
      translateText: async (text, source, target) => {
        calls.push({ text, source, target });
        return `T:${text}`;
      },
      getIO: () => null,
      now: () => new Date(),
    });
    await svc.startSession({
      sender: { _id: new ObjectId() },
      receiverId: receiverId.toString(),
      sessionId: "TL-3",
      senderLanguage: "en",
      receiverLanguage: "bn",
    });
    // Make every `users` read fail from here on.
    db.collection("users").findOne = async () => {
      throw new Error("users collection unavailable");
    };
    const res = await svc.finalizeSession({
      senderId: db.collection("messages").docs[0].senderId,
      sessionId: "TL-3",
      revision: 1,
      originalText: "resilient",
      awaitFinal: true,
    });
    ok("L3a a failing user read does not throw", res.outcome === "finalizing");
    ok("L3b the snapshot was used instead", calls.at(-1).target === "bn");
    ok("L3c the message still reached FINAL", docFor(db, "TL-3").liveState === LIVE_STATE.FINAL);
  }

  // L4. A profile change BETWEEN attempts is picked up by the retry.
  {
    let attempt = 0;
    const { svc, sender, receiverId, db, calls } = mk({
      userLanguage: "hi",
      translate: async (text, source, target) => {
        calls.push({ text, source, target });
        attempt += 1;
        if (attempt === 1) {
          const error = new Error("truncated");
          error.code = "provider_truncated";
          throw error;
        }
        return `T[${target}]:${text}`;
      },
    });
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "TL-4",
      senderLanguage: "bn",
      receiverLanguage: "hi",
    });
    await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "TL-4",
      revision: 1,
      originalText: "কথা",
      awaitFinal: true,
    });
    ok(
      "L4a the failed attempt recorded a safe code",
      docFor(db, "TL-4").translation.errorCode === "provider_truncated"
    );
    setUserLanguage(db, receiverId, "ar"); // the recipient switches language before the retry
    const retry = await svc.retryTranslation({
      senderId: sender._id,
      sessionId: "TL-4",
      awaitFinal: true, // durable retry: completed within the request
    });
    ok("L4b the retry re-entered finalization", retry.outcome === "finalizing");
    const doc = docFor(db, "TL-4");
    ok("L4c the retry targeted the NEW preference", calls.at(-1).target === "ar");
    ok("L4d the persisted target was updated with the retry", doc.translation.targetLanguage === "ar");
    ok(
      "L4e the retry produced the final text",
      doc.liveState === LIVE_STATE.FINAL && doc.translation.status === "done"
    );
  }

  // L5. A correction re-resolves the target as well.
  {
    const { svc, sender, receiverId, db, calls } = mk({ userLanguage: "hi" });
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "TL-5",
      senderLanguage: "bn",
      receiverLanguage: "hi",
    });
    await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "TL-5",
      revision: 1,
      originalText: "ভালো",
      awaitFinal: true,
    });
    setUserLanguage(db, receiverId, "ru");
    const corrected = await svc.correctTranscript({
      senderId: sender._id,
      sessionId: "TL-5",
      revision: 2,
      originalText: "ভালো আছি",
    });
    ok("L5a the correction was applied", corrected.outcome === "finalizing");
    ok("L5b the correction targeted the current preference", calls.at(-1).target === "ru");
    ok("L5c the corrected text (not the old one) was translated", calls.at(-1).text === "ভালো আছি");
  }

  // L6. A QUEUED worker replay uses the SAME persisted target (no snapshot drift).
  {
    const messageId = new ObjectId();
    const message = {
      _id: messageId,
      liveState: "finalizing",
      transcriptRevision: 3,
      transcript: { originalText: "queued text", senderLanguage: "bn", receiverLanguage: "bn" },
      translation: { claim: "claim-1", targetLanguage: "hi", sourceLanguage: "bn" },
    };
    const calls = [];
    const result = await processIntent({
      intentId: "i1",
      deps: {
        loadIntent: async () => ({
          _id: "i1",
          status: INTENT.PENDING,
          kind: JOB_KIND.VOICE_FINAL,
          messageId,
          sessionId: "TL-6",
          revision: 3,
          claim: "claim-1",
          forState: "final",
        }),
        loadMessage: async () => message,
        translateText: async (text, source, target, options) => {
          calls.push({ text, source, target, options });
          return "T";
        },
        applyLive: async () => ({ _id: messageId }),
        markDone: async () => {},
        markFailed: async () => {},
        markSuperseded: async () => {},
        now: () => new Date(),
      },
    });
    ok("L6a the queued replay processed the final intent", result.outcome === "done");
    ok("L6b it used the PERSISTED target, not the snapshot", calls[0].target === "hi");
    ok("L6c and the persisted source", calls[0].source === "bn");
    ok("L6d it translated the confirmed transcript", calls[0].text === "queued text");
    ok("L6e it asked for the final mode", calls[0].options.mode === "final");
  }

  // L7. Legacy documents (no persisted target) still replay from the snapshot.
  {
    const messageId = new ObjectId();
    const calls = [];
    const result = await processIntent({
      intentId: "i2",
      deps: {
        loadIntent: async () => ({
          _id: "i2",
          status: INTENT.PENDING,
          kind: JOB_KIND.VOICE_FINAL,
          messageId,
          sessionId: "TL-7",
          revision: 1,
          claim: null,
          forState: "final",
        }),
        loadMessage: async () => ({
          _id: messageId,
          liveState: "finalizing",
          transcriptRevision: 1,
          transcript: { originalText: "legacy", senderLanguage: "en", receiverLanguage: "bn" },
          translation: {},
        }),
        translateText: async (text, source, target) => {
          calls.push({ text, source, target });
          return "T";
        },
        applyLive: async () => ({ _id: messageId }),
        markDone: async () => {},
        markFailed: async () => {},
        markSuperseded: async () => {},
        now: () => new Date(),
      },
    });
    ok("L7a a document without a persisted target still replays", result.outcome === "done");
    ok("L7b it falls back to the session snapshot", calls[0].target === "bn");
  }
};


main()
  .then(() => {
    console.log(out.join("\n"));
    console.log(`SUMMARY live.target-language (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
    process.exitCode = fail ? 1 : 0;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
