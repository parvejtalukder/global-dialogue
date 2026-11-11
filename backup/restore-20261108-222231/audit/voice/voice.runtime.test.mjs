// RUNTIME-COMPOSITION regression tests for the wired Deepgram voice path:
// capture adapter â†’ streaming transport â†’ (direct mode) the real live pipeline â†’
// delta publication â†’ receiver reducer â†’ ONE bubble, plus Stop reconciliation.
// Everything is mocked: no audio is captured, no provider is called, nothing is sent.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ObjectId } from "mongodb";

import { createStreamingVoice } from "../../src/lib/client/voice/streamingVoice.js";
import { createLivePipeline } from "../../src/lib/client/voice/livePipeline.js";
import { applyLiveDelta, readableTranslation } from "../../src/lib/client/liveReducer.js";
import { createMockDB } from "./mockdb.mjs";
import { createLiveService, LIVE_STATE } from "../../src/lib/server/live.js";

const here = dirname(fileURLToPath(import.meta.url));
const HOOK_SRC = readFileSync(join(here, "../../src/hooks/useLiveVoice.js"), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

const fakeSocket = () => {
  const sent = [];
  const socket = {
    sent,
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send: (data) => sent.push(data),
    close: () => socket.onclose && socket.onclose({ code: 1000 }),
    emit: (obj) => socket.onmessage && socket.onmessage({ data: JSON.stringify(obj) }),
  };
  return socket;
};

const fakeCapture = ({ onChunk, onStop }) => ({
  async start() {
    // Emulate MediaRecorder's periodic dataavailable events (audio DURING recording).
    onChunk(Buffer.from("chunk-1"));
    onChunk(Buffer.from("chunk-2"));
    return { ok: true, containerized: true, mimeType: "audio/webm;codecs=opus" };
  },
  // Mirror the real adapter: recorder.stop() flushes the LAST chunk, then fires onstop.
  stop() {
    onChunk(Buffer.from("chunk-final"));
    if (onStop) onStop();
  },
});

const gatewayVoice = (socket, extra = {}) =>
  createStreamingVoice({
    apiFetch: async () => ({
      data: { transport: "gateway", gatewayUrl: "wss://gw/voice?s=1", language: "bn", model: "nova-3" },
    }),
    sessionId: "S1",
    receiverId: "r1",
    captureFactory: fakeCapture,
    WebSocketImpl: function () {
      return socket;
    },
    ...extra,
  });

const directVoice = (socket, sessionId, apiFetch, extra = {}) =>
  createStreamingVoice({
    apiFetch,
    sessionId,
    receiverId: "r1",
    captureFactory: fakeCapture,
    WebSocketImpl: function () {
      return socket;
    },
    ...extra,
  });

test("V1: GATEWAY mode keeps the sender's live transcript updating and does NOT double-submit", async () => {
  const socket = fakeSocket();
  const interims = [];
  const transcripts = [];
  let submits = 0;
  const voice = gatewayVoice(socket, {
    onInterim: (t) => interims.push(t),
    onTranscript: (t) => transcripts.push(t),
  });
  voice.attachPipeline({ pushEvent: () => (submits += 1) });
  const started = await voice.start();
  assert.equal(started.ok, true);
  assert.equal(started.mode, "gateway");
  assert.equal(started.language, "bn", "the recognizer language came from the server");
  assert.equal(socket.sent.length, 2, "audio was sent to the gateway WHILE recording");
  socket.emit({ type: "status", kind: "transcript", interim: "ami bhalo", confirmed: "", provisional: "ami bhalo" });
  await flush();
  assert.equal(interims.at(-1), "ami bhalo", "the composer live area received the interim transcript");
  assert.equal(submits, 0, "the gateway owns submission; the client must not duplicate it");
  assert.equal(voice.provisional(), "ami bhalo", "the hypothesis is held for Stop reconciliation");
  assert.equal(voice.transcript(), "", "nothing is treated as confirmed recognition");

  socket.emit({
    type: "status",
    kind: "transcript",
    interim: "ami bhalo achi",
    confirmed: "ami bhalo",
    provisional: "achi",
  });
  await flush();
  assert.equal(voice.transcript(), "ami bhalo", "confirmed text is mirrored from the gateway");
  assert.equal(voice.provisional(), "achi");
  assert.equal(transcripts.at(-1), "ami bhalo");
  voice.stop();
  assert.ok(String(socket.sent.at(-1)).includes("stop"), "Stop sends the control message");
});

test("V2: DIRECT mode submits the interim hypothesis IMMEDIATELY, before any is_final", async () => {
  const socket = fakeSocket();
  const calls = [];
  const pipeline = createLivePipeline({
    apiFetch: async (req) => {
      calls.push({ path: req.path, body: JSON.parse(req.body) });
      return { ok: true };
    },
  });
  pipeline.begin({ sessionId: "S2", gen: 1 });
  const voice = directVoice(socket, "S2", async () => ({
    data: {
      transport: "deepgram-direct",
      listenUrl: "wss://api.deepgram.com/v1/listen?language=bn&interim_results=true",
      token: "jwt",
      language: "bn",
      model: "nova-3",
    },
  }));
  voice.attachPipeline({ pushEvent: (event) => pipeline.pushEvent({ gen: 1, instance: 1, ...event }) });
  await voice.start();
  socket.emit({ type: "Results", is_final: false, channel: { alternatives: [{ transcript: "ami bhalo" }] } });
  await flush();
  assert.equal(calls.length, 1, "the FIRST changed hypothesis was submitted with no timer and no final marker");
  assert.equal(calls[0].body.provisionalText, "ami bhalo");
  assert.equal(calls[0].body.originalText, "", "the hypothesis is never promoted to confirmed text");

  socket.emit({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "ami bhalo" }] } });
  await flush();
  assert.equal(calls.length, 2, "is_final reconciles content (it never gates sharing)");
  assert.equal(calls[1].body.originalText, "ami bhalo");
  assert.equal(voice.transcript(), "ami bhalo");
  assert.equal(voice.provisional(), "", "the hypothesis was consumed exactly once");

  voice.stop();
  assert.ok(String(socket.sent.at(-1)).includes("Finalize"), "Stop finalizes the provider stream");
  voice.close();
  assert.ok(socket.sent.some((m) => String(m).includes("CloseStream")), "and then closes it");
});

test("V3: an interim-only recording is preserved as UNCONFIRMED at Stop (never a false cancel)", async () => {
  const socket = fakeSocket();
  const voice = directVoice(socket, "S3", async () => ({
    data: { transport: "deepgram-direct", listenUrl: "wss://x/v1/listen", token: "jwt", language: "bn" },
  }));
  await voice.start();
  socket.emit({ type: "Results", is_final: false, channel: { alternatives: [{ transcript: "one two" }] } });
  await flush();
  voice.stop();
  assert.equal(voice.transcript(), "", "no stable result arrived");
  assert.equal(voice.provisional(), "one two", "the unstable speech is kept for reconciliation");
});

test("V4: streamed translation deltas reach the receiver's ONE bubble before completion", () => {
  const messages = [{ _id: "m1", kind: "live", liveState: "live", translation: {}, segments: [] }];
  const first = applyLiveDelta(messages, {
    messageId: "m1",
    revision: 3,
    attemptId: "a1",
    seq: 1,
    text: "à¦†à¦®à¦¿ à¦­à¦¾à¦²à§‹",
  });
  assert.equal(readableTranslation(first[0]), "à¦†à¦®à¦¿ à¦­à¦¾à¦²à§‹", "partial output is visible immediately");
  const second = applyLiveDelta(first, {
    messageId: "m1",
    revision: 3,
    attemptId: "a1",
    seq: 2,
    text: "à¦†à¦®à¦¿ à¦­à¦¾à¦²à§‹ à¦†à¦›à¦¿",
  });
  assert.equal(second.length, 1, "still ONE evolving bubble");
  assert.equal(readableTranslation(second[0]), "à¦†à¦®à¦¿ à¦­à¦¾à¦²à§‹ à¦†à¦›à¦¿", "the newer partial replaced the old one");
  const stale = applyLiveDelta(second, {
    messageId: "m1",
    revision: 2,
    attemptId: "a0",
    seq: 9,
    text: "old",
  });
  assert.equal(readableTranslation(stale[0]), "à¦†à¦®à¦¿ à¦­à¦¾à¦²à§‹ à¦†à¦›à¦¿", "obsolete output cannot regress the bubble");
});

test("V5: the P2P hook now uses the streaming runtime, not browser SpeechRecognition", () => {
  assert.match(HOOK_SRC, /createStreamingVoice/, "the hook composes the Deepgram runtime");
  assert.match(HOOK_SRC, /createAudioCapture/, "capture comes from the streaming capture adapter");
  assert.doesNotMatch(HOOK_SRC, /new Ctor\(\)/, "the browser recognizer is no longer instantiated for P2P");
  assert.doesNotMatch(HOOK_SRC, /recog\.onresult/, "no browser recognizer result wiring remains in the P2P hook");
  assert.match(HOOK_SRC, /s\.voice\.stop\(\)/, "Stop drives the streaming runtime");
  assert.match(HOOK_SRC, /s\.voice\.mode\(\) === "gateway"/, "finalization reconciles the mode-correct transcript");
});

test("V6: an EMPTY finalize request never overwrites speech already accepted server-side", async () => {
  const db = createMockDB();
  const sender = { _id: new ObjectId() };
  const receiverId = new ObjectId().toString();
  const svc = createLiveService({
    getDB: async () => db,
    translateText: async (text, s, t) => `T[${t}]:${text}`,
    getIO: () => null,
  });
  await svc.startSession({ sender, receiverId, sessionId: "S-V6", senderLanguage: "bn", receiverLanguage: "en" });
  // The gateway already submitted the accepted speech.
  await svc.applySnapshot({
    senderId: sender._id,
    sessionId: "S-V6",
    revision: 1,
    originalText: "ami bhalo achi",
    provisionalText: "",
  });
  // The client sends an EMPTY finalize body (it may legitimately not hold the text).
  const result = await svc.finalizeSession({
    senderId: sender._id,
    sessionId: "S-V6",
    revision: 2,
    originalText: "",
  });
  // The final translation completes asynchronously inside the request drain.
  await new Promise((resolve) => setTimeout(resolve, 30));
  const doc = db.collection("messages").docs[0];
  assert.notEqual(result.outcome, "cancelled", "accepted speech is never cancelled as 'no speech'");
  assert.equal(doc.transcript.originalText, "ami bhalo achi", "the stored transcript is authoritative");
  assert.equal(doc.liveState, LIVE_STATE.FINAL, "and the session reaches a real FINAL state");
});


test("V7: every live route that USES translateTextStream IMPORTS it (the 500 regression)", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      const p = join(dir, entry);
      if (statSync(p).isDirectory()) walk(p);
      else if (entry === "route.js") files.push(p);
    }
  };
  walk(join(here, "../../src/app/api/messages/live"));
  assert.ok(files.length >= 6, "live routes exist");
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    if (!src.includes("translateTextStream")) continue;
    assert.match(src, /import \{ translateTextStream \} from "@\/lib\/server\/translateStream"/, `${file} must IMPORT the streaming translator it uses`);
  }
  const mod = readFileSync(join(here, "../../src/lib/server/translateStream.js"), "utf8");
  assert.match(mod, /export const translateTextStream/, "and that module really exports it");
});

test("V8: direct mode needs no gateway, and queue-enabled streaming is rejected explicitly", () => {
  const route = readFileSync(join(here, "../../src/app/api/voice/token/route.js"), "utf8");
  assert.match(route, /transport: "deepgram-direct"/, "direct mode is issued when no gateway is configured");
  assert.match(route, /if \(gatewayBase\)/, "the gateway is only an optional branch");
  assert.match(route, /queue_streaming_unsupported/, "queue-enabled streaming is rejected explicitly");
  assert.match(route, /TRANSLATION_QUEUE === "1"/, "without mutating queue flags");
});
