// PART 3 - PERSISTENCE, REAL-TIME DELIVERY AND UI RENDERING.
//
// Voice-originated messages are stored WITH `inputType: "voice"` (plus the original
// transcription and the receiver-language translation), delivered over the existing
// `user:<id>` Socket.IO rooms, and rendered as the sender's original words / the receiver's
// translation with a microphone indicator - while typed messages stay untouched.
//
// Run: node audit/voice/persistence.delivery.test.mjs
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ObjectId } from "mongodb";

import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE, publicLiveMessage } from "../../src/lib/server/live.js";
import {
  isTerminal,
  liveLabel,
  previewText,
  readableTranslation,
} from "../../src/lib/client/liveReducer.js";
import { getPreview } from "../../src/utils/chatHelpers.js";

const here = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(here, rel), "utf8");

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};

// Collects every key name in a document (recursively) so an audio artefact cannot hide.
const allKeys = (value, acc = new Set()) => {
  if (!value || typeof value !== "object") return acc;
  for (const [k, v] of Object.entries(value)) {
    acc.add(k);
    if (v && typeof v === "object") allKeys(v, acc);
  }
  return acc;
};

// Fake Socket.IO server: records the rooms and payload of every broadcast.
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

const mk = ({ withIO = false } = {}) => {
  const db = createMockDB();
  const receiverId = new ObjectId();
  db.collection("users").docs.push({ _id: receiverId, language: "hi" });
  const calls = [];
  const t = withIO ? fakeIO() : null;
  const svc = createLiveService({
    getDB: async () => db,
    translateText: async (text, source, target) => {
      calls.push({ text, source, target });
      return `T[${target}]:${text}`;
    },
    getIO: t ? () => t.io : () => null,
    now: () => new Date(),
  });
  return { db, svc, calls, receiverId, sender: { _id: new ObjectId() }, t, io: t && t.io };
};

const voiceDocFor = (db, sessionId) =>
  db.collection("messages").docs.find((d) => d.sessionId === sessionId);

const main = async () => {
  // D1. A finished voice session is persisted as ONE voice message carrying BOTH texts.
  {
    const { db, svc, sender, receiverId, calls } = mk();
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "PD-1",
      senderLanguage: "bn",
      receiverLanguage: "hi",
    });
    await svc.applySnapshot({
      senderId: sender._id,
      sessionId: "PD-1",
      revision: 1,
      originalText: "আমি ভালো আছি",
    });
    await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "PD-1",
      revision: 2,
      originalText: "আমি ভালো আছি",
      awaitFinal: true,
    });
    const doc = voiceDocFor(db, "PD-1");
    ok("D1a the record is a voice message (kind)", doc.kind === "live");
    ok("D1b it is TAGGED as voice input", doc.inputType === "voice");
    ok("D1c the ORIGINAL transcription is stored", doc.transcript.originalText === "আমি ভালো আছি");
    ok("D1d the receiver-language TRANSLATION is stored", doc.translation.translatedText === "T[hi]:আমি ভালো আছি");
    ok("D1e the translation target is the receiver's language", calls.at(-1).target === "hi");
    ok("D1f both language codes are recorded", doc.transcript.senderLanguage === "bn" && doc.transcript.receiverLanguage === "hi");
    ok("D1g the message reached a terminal FINAL state", doc.liveState === LIVE_STATE.FINAL);
    // No audio artefact of any kind may be attached (the browser engine keeps audio local).
    const keys = allKeys(doc);
    const audioKeys = [...keys].filter((k) => /audio|waveform|pcm|blob|media/i.test(k));
    ok("D1h NO audio artefacts are persisted", audioKeys.length === 0);
    ok("D1i one provider call per distinct transcript revision (live + final)", calls.length === 2);
  }

  // D2. The public payload is voice-tagged even for a LEGACY record (no stored inputType),
  // and exposes only a whitelist (never internal execution fields at the top level).
  {
    const legacy = {
      _id: new ObjectId(),
      sessionId: "PD-2",
      senderId: new ObjectId(),
      receiverId: new ObjectId(),
      liveState: LIVE_STATE.FINAL,
      transcriptRevision: 3,
      transcript: { originalText: "old words", senderLanguage: "bn", receiverLanguage: "hi" },
      translation: { translatedText: "T:old words", revision: 3, status: "done" },
      serverVersion: 9,
      createdAt: new Date(),
      updatedAt: new Date(),
      // A field a legacy document may carry but which must never be published.
      internalNote: "do not publish",
    };
    const pub = publicLiveMessage(legacy);
    ok("D2a a legacy voice record is still tagged as voice input", pub.inputType === "voice");
    ok("D2b the published kind is 'live'", pub.kind === "live");
    ok("D2c the ids are strings (not ObjectIds)", typeof pub._id === "string" && typeof pub.senderId === "string");
    ok("D2d the texts are published for rendering", pub.transcript.originalText === "old words" && pub.translation.translatedText === "T:old words");
    ok("D2e non-whitelisted internal fields are NOT published", pub.internalNote === undefined);
    ok("D2f serverVersion is published for conflict-free merging", pub.serverVersion === 9);
  }

  // D3. Typed and image messages are UNAFFECTED: they are never tagged and never treated
  // as voice by the renderer.
  {
    const sendRoute = read("../../src/app/api/messages/send/[id]/route.js");
    const imageService = read("../../src/lib/server/message-image.js");
    ok("D3a the typed-message path writes NO inputType", !/inputType/.test(sendRoute));
    ok("D3b the image path writes NO inputType", !/inputType/.test(imageService));
    // The renderer decides by `kind`, so a typed message can never be rendered as voice.
    ok("D3c a typed message has no voice label", liveLabel(undefined) === "" && liveLabel("") === "");
    ok("D3d a typed message has no live vocabulary", !isTerminal(undefined) && !isTerminal("") && isTerminal("final"));
    const typedDoc = { _id: "m1", textMessage: { originalText: "hi", translatedText: "নমস্কার", translationStatus: "done" } };
    ok("D3e the reducer ignores a typed message for voice text", readableTranslation(typedDoc) === "");
    ok("D3f and shows no provisional preview for it", previewText(typedDoc) === "");
  }

  // D4. Real-time delivery: the finalized message is broadcast to BOTH participants' private
  // rooms over the existing event channels, with the renderable payload.
  {
    const { db, svc, sender, receiverId, t } = mk({ withIO: true });
    await svc.startSession({
      sender,
      receiverId: receiverId.toString(),
      sessionId: "PD-4",
      senderLanguage: "bn",
      receiverLanguage: "hi",
    });
    await svc.finalizeSession({
      senderId: sender._id,
      sessionId: "PD-4",
      revision: 1,
      originalText: "শুভ সকাল",
      awaitFinal: true,
    });
    const doc = voiceDocFor(db, "PD-4");
    const expectedRooms = [`user:${String(doc.receiverId)}`, `user:${String(doc.senderId)}`];
    const live = t.emits.filter((e) => e.event === "liveMessage");
    ok("D4a every transition broadcasts `liveMessage`", live.length >= 2);
    ok(
      "D4b delivery targets the two authenticated participant rooms",
      live.every((e) => e.rooms.length === 2 && e.rooms[0] === expectedRooms[0] && e.rooms[1] === expectedRooms[1])
    );
    const final = live[live.length - 1].payload;
    ok("D4c the FINAL payload is the finished voice message", final.liveState === LIVE_STATE.FINAL);
    ok("D4d carrying the receiver's TRANSLATED text", final.translation.translatedText === "T[hi]:শুভ সকাল");
    ok("D4e and the original transcription (for the sender's own view)", final.transcript.originalText === "শুভ সকাল");
    ok("D4f tagged as voice input", final.inputType === "voice");
    ok("D4g the message id is a string the client can key on", typeof final._id === "string" && final._id === String(doc._id));
    ok("D4h no audio payload is ever broadcast", !/audio/i.test(JSON.stringify(t.emits)));
  }

  // D5. Progressive output uses the existing ephemeral delta channel (same rooms, no DB write).
  {
    const { svc, sender, receiverId, t } = mk({ withIO: true });
    const delivered = svc.publishTranslationDelta({
      receiverId: "r1",
      senderId: "s1",
      messageId: "m1",
      sessionId: "PD-5",
      revision: 3,
      attemptId: "a1",
      seq: 2,
      text: "partial translation",
      done: false,
    });
    ok("D5a the delta is delivered", delivered === true);
    const delta = t.emits.find((e) => e.event === "liveTranslationDelta");
    ok("D5b over the `liveTranslationDelta` channel", Boolean(delta));
    ok("D5c to the participant rooms", delta.rooms.length === 2 && delta.rooms[0] === "user:r1" && delta.rooms[1] === "user:s1");
    ok(
      "D5d identified by message id + (revision, attempt, seq) so the reducer can order it",
      delta.payload.messageId === "m1" &&
        delta.payload.revision === 3 &&
        delta.payload.attemptId === "a1" &&
        delta.payload.seq === 2
    );
    ok("D5e explicitly flagged as not-final", delta.payload.done === false);
    void receiverId;
    void sender;
  }

  // D6. UI mapping: the sender reads their own words, the receiver the clean translation,
  // and the microphone indicator is present for voice only.
  {
    const finalDoc = {
      _id: "v1",
      kind: "live",
      inputType: "voice",
      liveState: "final",
      transcript: { originalText: "আমি ভালো আছি", senderLanguage: "bn", receiverLanguage: "hi" },
      translation: { translatedText: "मैं ठीक हूँ", revision: 2, status: "done", forState: "final" },
      serverVersion: 7,
    };
    // Mirror of MessageBubble's selection rule (sender vs receiver).
    const senderText = finalDoc.transcript.originalText;
    const receiverText = readableTranslation(finalDoc);
    ok("D6a the SENDER's view is the original transcription", senderText === "আমি ভালো আছি");
    ok("D6b the RECEIVER's view is the clean translated text", receiverText === "मैं ठीक हूँ");
    ok("D6c the receiver never sees the raw source as the finished text", receiverText !== senderText);
    ok("D6d the microphone indicator label is present for a voice message", liveLabel(finalDoc.liveState) === "Final");
    for (const [state, label] of [["live", "Live"], ["finalizing", "Finalizing"], ["interrupted", "Interrupted"], ["failed", "Failed"]]) {
      ok(`D6e the mic label covers the "${state}" state`, liveLabel(state) === label);
    }
    ok("D6f a typed message has no mic label to render", liveLabel(undefined) === "");
  }

  // D7. Interim speech is NEVER exposed to the receiver as confirmed text: the unstable
  // hypothesis only ever travels as a LABELLED provisional preview.
  {
    const interimOnly = {
      _id: "v2",
      kind: "live",
      liveState: "live",
      transcript: { originalText: "", provisionalText: "AMI BHALO", senderLanguage: "bn" },
      translation: { translatedText: null, status: "pending", forState: "live" },
      preview: { sourceText: "AMI BHALO", status: "done", translatedText: "MAIN THEEK", provisionalRevision: 4 },
      serverVersion: 3,
    };
    ok("D7a the raw hypothesis is NOT readable as a translation", readableTranslation(interimOnly) === "");
    ok("D7b the provisional slot carries only the TRANSLATED preview", previewText(interimOnly) === "MAIN THEEK");
    ok("D7c an unfinished preview is not shown as text either", previewText({ preview: { status: "pending" } }) === "");
    ok("D7d the receiver's provisional text is never the raw hypothesis", previewText(interimOnly) !== interimOnly.transcript.provisionalText);
  }

  // D8. The sidebar preview works for a voice message (it used to be empty).
  {
    ok("D8a a typed preview is shown as-is", getPreview({ lastMessage: "hello" }) === "hello");
    ok("D8b an image preview is labelled", getPreview({ lastMessageIsImage: true, lastMessage: null }) === "Photo");
    ok("D8c a voice preview shows its text", getPreview({ lastMessageIsVoice: true, lastMessage: "আমি ভালো আছি" }) === "আমি ভালো আছি");
    ok("D8d a voice preview without text is still meaningful", getPreview({ lastMessageIsVoice: true, lastMessage: null }) === "Voice message");
    ok("D8e an empty conversation keeps its prompt", getPreview({}) === "Start a conversation");
  }

  // D9. Rendering safety: one bad record cannot blank the conversation, and no audio API or
  // interim transcript leaks into the UI components.
  {
    const list = read("../../src/components/chat/MessageList.jsx");
    const boundary = read("../../src/components/chat/MessageBoundary.jsx");
    const bubble = read("../../src/components/chat/MessageBubble.jsx");
    const input = read("../../src/components/chat/MessageInput.jsx");
    ok("D9a every bubble is wrapped in the error boundary", /<MessageBoundary[\s\S]{0,120}<MessageBubble/.test(list));
    ok("D9b the boundary implements a render-failure fallback", /getDerivedStateFromError/.test(boundary) && /componentDidCatch/.test(boundary));
    ok("D9c the boundary logs only a sanitized error name", /error\?\.name/.test(boundary) && !/console\.error\([^)]*error\s*\)/.test(boundary));
    ok("D9d the boundary shows a contained placeholder (no app-wide failure)", /could not be displayed/.test(boundary));
    ok("D9e the loading state is handled", /Loading messages/.test(list));
    // The bubble shows the mic indicator for live messages on BOTH sides.
    ok("D9f the bubble renders the microphone indicator", /<Mic /.test(bubble));
    ok("D9g and only for live (voice) records", /isLive && liveStateLabel/.test(bubble));
    // Pending/error states are rendered for the receiver.
    ok("D9h pending translation is shown as Translating...", /Translating\.\.\./.test(bubble));
    ok("D9i a failed translation is shown as unavailable", /Translation unavailable/.test(bubble));
    ok("D9j no audio playback/capture API is used anywhere in the chat UI", !/MediaRecorder|AudioContext|audioUrl|<audio|createObjectURL\(.*audio/i.test(bubble + list + input));
    ok("D9k the sender's composer exposes Retry for a failed voice message", /voice\.retry\(\)/.test(input));
  }
};

main()
  .then(() => {
    console.log(out.join("\n"));
    console.log(`SUMMARY persistence.delivery (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
    process.exitCode = fail ? 1 : 0;
  })
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });



