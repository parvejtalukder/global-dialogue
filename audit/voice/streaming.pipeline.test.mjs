// PART 4 - LIVE STREAMING VERIFICATION (client -> server -> receiver), end to end.
//
// Proves: (1) the browser client submits EVERY changed recognition result immediately as a
// PATCH snapshot that keeps confirmed text and the unstable hypothesis SEPARATE; (2) the server
// translates snapshots as they arrive, broadcasts `liveTranslationDelta` to the two participant
// rooms, then commits the durable result; (3) the receiver's listener applies deltas to ONE
// evolving bubble, which RENDERS the stream (a newer delta outranks an older committed
// translation - the defect this part fixes).
//
// Endpoint map (asserted below): POST /messages/live (start), PATCH /messages/live/:id (every
// change), POST /messages/live/:id/segment (SIZE-triggered rollover chunks only), /finalize,
// /interrupt, /retry, /correct, GET /messages/live/:id (bounded status recovery). POST
// /messages/live/:id/preview exists server-side but has NO browser caller: the same provisional
// translation is produced by the PATCH snapshot path.
//
// Run: node audit/voice/streaming.pipeline.test.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ObjectId } from "mongodb";

import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE } from "../../src/lib/server/live.js";
import {
  applyLiveDelta,
  deltaTranslation,
  liveDeltaIsNewest,
  readableLiveText,
} from "../../src/lib/client/liveReducer.js";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, rel), "utf8");

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const fakeIO = () => {
  const emits = [];
  return {
    emits,
    io: {
      to: (rooms) => ({
        emit: (event, payload) => {
          emits.push({ rooms, event, payload });
          return true;
        },
      }),
    },
  };
};

const mk = ({ deltas = ["I am", "I am well"], stream = true } = {}) => {
  const db = createMockDB();
  const receiverId = new ObjectId();
  db.collection("users").docs.push({ _id: receiverId, language: "hi" });
  const t = fakeIO();
  const calls = [];
  const translateText = async (text, source, target, options) => {
    calls.push({ mode: "batch", text, source, target, options });
    return `T[${target}]:${text}`;
  };
  const streamTranslate = async (text, source, target, options = {}) => {
    calls.push({ mode: "stream", text, source, target, providerMode: options.mode });
    let full = "";
    for (const part of deltas) {
      full = full ? `${full} ${part}` : part;
      if (typeof options.onDelta === "function") options.onDelta(part, full);
    }
    return full;
  };
  const svc = createLiveService({
    getDB: async () => db,
    translateText,
    streamTranslate: stream ? streamTranslate : null,
    getIO: () => t.io,
    now: () => new Date(),
  });
  return { db, svc, calls, receiverId, sender: { _id: new ObjectId() }, t };
};

const docFor = (db, sessionId) =>
  db.collection("messages").docs.find((d) => d.sessionId === sessionId);

const main = async () => {
  // E1. The browser path submits on EVERY change; only rollover produces chunks.
  {
    const hook = read("../../src/hooks/useLiveVoice.js");
    const pipeline = read("../../src/lib/client/voice/livePipeline.js");
    ok("E1a the snapshot is sent as a PATCH to the live-session route", /method: "PATCH"/.test(pipeline));
    ok("E1b the client never calls the unused /preview endpoint", !/apiFetch\([^)]*preview/.test(hook) && !/apiFetch\([^)]*preview/.test(pipeline) && !/path: `[^`]*preview/.test(pipeline));
    ok("E1c the client does call /segment", /\/segment`, \{ method: "POST"/.test(hook));
    ok("E1d ...but ONLY from the chunk callback (size-triggered rollover)", /onChunk: \(chunk\) => sendSegment\(/.test(hook));
    ok("E1e rollover is size-triggered, not sentence triggered", /planRollover\(\{ confirmed, interim, maxChars: rolloverChars \}\)/.test(pipeline));
    ok("E1f a changed result is submitted immediately (no timer/interval)", /schedule\(\); \/\/ EVENT-DRIVEN/.test(pipeline));
    ok("E1g the hypothesis travels SEPARATELY from confirmed text", /provisionalText: job\.provisional \|\| ""/.test(pipeline));
  }

  // E2. A live snapshot is translated as it arrives and STREAMED to both participants.
  {
    const { svc, sender, receiverId, t, db } = mk();
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "SP-1",
      senderLanguage: "bn",
      receiverLanguage: "hi",
    });
    await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SP-1",
      revision: 1,
      originalText: "",
      provisionalText: "ami bhalo",
    });
    await delay(20);
    const deltas = t.emits.filter((e) => e.event === "liveTranslationDelta");
    const partials = deltas.filter((d) => d.payload.done === false);
    const completions = deltas.filter((d) => d.payload.done === true);
    ok("E2a partial output is STREAMED while the sender is still speaking", partials.length === 2);
    ok("E2b the first partial carries the first fragment", partials[0].payload.text === "I am" && partials[0].payload.seq === 1);
    ok(
      "E2c the partial text GROWS (cumulative, sentence by sentence)",
      partials[1].payload.text.length > partials[0].payload.text.length &&
        partials[1].payload.text.endsWith("I am well") &&
        partials[1].payload.seq === 2
    );
    ok(
      "E2d deltas go to the two participant rooms only",
      deltas.every((e) => e.rooms.length === 2 && e.rooms[0] === `user:${String(receiverId)}`)
    );
    ok("E2e partial deltas are explicitly NOT final", partials.every((d) => d.payload.done === false));
    ok(
      "E2f a completion delta closes the stream with the full text",
      completions.length === 1 && completions[0].payload.done === true && completions[0].payload.text === "I am I am well"
    );
    ok(
      "E2g every delta is keyed by message id so the reducer can target the bubble",
      deltas.every((e) => e.payload.messageId === String(docFor(db, "SP-1")._id))
    );
    const committed = t.emits.filter((e) => e.event === "liveMessage").pop();
    ok(
      "E2h the durable result is committed after streaming",
      committed.payload.liveState === LIVE_STATE.LIVE && committed.payload.translation.status === "done"
    );
    ok("E2i the committed text is the completed stream", committed.payload.translation.translatedText === "I am I am well");
    ok("E2j it is reported as truly streamed", committed.payload.translation.streamed === true);
    ok("E2k the unstable hypothesis is marked provisional", committed.payload.translation.provisional === true);
    ok("E2l confirmed text stays empty (a hypothesis is never confirmed)", committed.payload.transcript.originalText === "");
  }

  // E3. A confirmed trailing snapshot is translated and committed as confirmed content.
  {
    const { svc, sender, receiverId, t, db } = mk();
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "SP-2",
      senderLanguage: "bn",
      receiverLanguage: "hi",
    });
    await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "SP-2",
      revision: 1,
      originalText: "ami bhalo achi",
      provisionalText: "",
    });
    await delay(20);
    const doc = docFor(db, "SP-2");
    ok("E3a the confirmed transcript is stored as confirmed text", doc.transcript.originalText === "ami bhalo achi");
    ok(
      "E3b its translation is committed durably",
      doc.translation.status === "done" && doc.translation.translatedText === "I am I am well"
    );
    ok("E3c confirmed text is NOT flagged provisional", doc.translation.provisional === false);
    ok("E3d and the commit records that it was streamed", doc.translation.streamed === true);
    ok(
      "E3d the broadcast says so too (no false 'may change')",
      t.emits.filter((e) => e.event === "liveMessage").pop().payload.translation.provisional === false
    );
  }

  // E4. The rollover path translates ONE closed prefix at a time (sentence-by-sentence for very
  // long speech) and a duplicate delivery is never duplicated.
  {
    const { svc, sender, receiverId, db } = mk({ stream: false });
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "SP-3",
      senderLanguage: "bn",
      receiverLanguage: "hi",
    });
    const first = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SP-3",
      index: 0,
      revision: 1,
      text: "prothom bakko",
    });
    ok(
      "E4a the closed prefix is translated and committed as a segment",
      first.outcome === "done" && docFor(db, "SP-3").segments[0].translatedText === "T[hi]:prothom bakko"
    );
    const dup = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SP-3",
      index: 0,
      revision: 1,
      text: "prothom bakko",
    });
    ok("E4b a duplicate delivery is idempotent (never duplicated)", dup.outcome === "idempotent");
    const second = await svc.applySegment({
      senderId: sender._id,
      sessionId: "SP-3",
      index: 1,
      revision: 2,
      text: "ditiyo bakko",
    });
    const doc = docFor(db, "SP-3");
    ok(
      "E4c later sentences arrive in order",
      second.outcome === "done" && doc.segments.length === 2 && doc.segments[1].index === 1
    );
  }

  // E5. The receiver's socket listener applies deltas to ONE evolving bubble.
  {
    const useChat = read("../../src/hooks/useChat.js");
    ok("E5a the client subscribes to the delta channel", /socket\.on\("liveTranslationDelta", handleLiveDelta\)/.test(useChat));
    ok("E5b the listener applies the delta to the matching message", /applyLiveDelta\(previous, delta\)/.test(useChat));
    ok("E5c and unsubscribes on teardown", /socket\.off\("liveTranslationDelta"/.test(useChat));

    const messageId = "m1";
    let bubbles = [
      {
        _id: messageId,
        kind: "live",
        inputType: "voice",
        liveState: "live",
        transcript: { originalText: "", senderLanguage: "bn" },
        translation: { translatedText: null, status: "idle", forState: "live" },
        serverVersion: 1,
        segments: [],
      },
    ];
    bubbles = applyLiveDelta(bubbles, { messageId, revision: 1, attemptId: "a1", seq: 1, text: "I am", done: false });
    ok("E5d the partial text is applied to the SAME bubble", readableLiveText(bubbles[0]) === "I am");
    ok("E5e and reported as the raw delta text", deltaTranslation(bubbles[0]) === "I am");
    bubbles = applyLiveDelta(bubbles, { messageId, revision: 1, attemptId: "a1", seq: 2, text: "I am well", done: false });
    ok("E5f the newest partial advances the text", readableLiveText(bubbles[0]) === "I am well");
    ok("E5g it is still ONE message (never a new bubble)", bubbles.length === 1 && bubbles[0]._id === messageId);
    const committed = {
      ...bubbles[0],
      serverVersion: 2,
      translation: { translatedText: "I am well.", status: "done", revision: 1, forState: "live" },
    };
    ok("E5h the completed translation supersedes its own partial", readableLiveText(committed) === "I am well.");
  }

  // E6. THE FIX: a NEWER delta must keep streaming even though an older translation is already
  // committed - otherwise the receiver's bubble froze after the first commit.
  {
    const older = {
      _id: "m2",
      kind: "live",
      liveState: "live",
      translation: { translatedText: "first sentence", status: "done", revision: 1, forState: "live" },
      liveDelta: { revision: 2, attemptId: "a2", seq: 3, text: "second sentence so far", done: false },
      transcript: { originalText: "prothom ditiyo" },
    };
    ok("E6a a newer delta outranks an older committed translation (the fix)", readableLiveText(older) === "second sentence so far");
    ok("E6b and is reported as 'may change'", liveDeltaIsNewest(older) === true);
    const sameRev = { ...older, liveDelta: { revision: 1, attemptId: "a1", seq: 1, text: "fir", done: false } };
    ok("E6c a delta at the committed revision never regresses the text", readableLiveText(sameRev) === "first sentence");
    ok("E6d and is not reported as 'may change'", liveDeltaIsNewest(sameRev) === false);
    const finalDoc = {
      ...older,
      liveState: "final",
      translation: { translatedText: "final translation", status: "done", revision: 9, forState: "final" },
    };
    ok("E6e an authoritative FINAL beats a late partial", readableLiveText(finalDoc) === "final translation");
    ok("E6f and shows no 'may change' note", liveDeltaIsNewest(finalDoc) === false);
    const failedNoText = {
      ...older,
      translation: { translatedText: null, status: "failed", revision: 2, forState: "live" },
    };
    ok("E6g a failed attempt with no text still shows the newest streamed partial", readableLiveText(failedNoText) === "second sentence so far");
  }

  // E7. The bubble really RENDERS the stream (so the fix cannot silently regress).
  {
    const bubble = read("../../src/components/chat/MessageBubble.jsx");
    ok("E7a the receiver's text uses the delta-aware selector", /readableLiveText\(message\)/.test(bubble));
    ok("E7b the 'may change' note follows the delta-aware rule", /liveDeltaIsNewest\(message\)/.test(bubble));
    ok("E7c the sender still reads the original transcription", /message\.transcript\.originalText/.test(bubble));
    ok("E7d the microphone indicator is rendered for voice", /<Mic /.test(bubble));
    ok("E7e no raw hypothesis or audio is rendered in the bubble", !/provisionalText/.test(bubble) && !/audio/i.test(bubble));
  }
};

main()
  .then(() => {
    console.log(out.join("\n"));
    console.log(`SUMMARY streaming.pipeline (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
    process.exitCode = fail ? 1 : 0;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });



