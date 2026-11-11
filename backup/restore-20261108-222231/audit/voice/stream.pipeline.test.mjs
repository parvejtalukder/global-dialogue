// EXECUTABLE tests for the Deepgram streaming replacement path:
// capture adapter â†’ transport adapter â†’ gateway accumulator/submitter â†’ service
// submission, plus streaming-translation parsing and receiver delta merging.
// Everything is mocked: no audio is recorded, no provider is called, nothing is sent.
import test from "node:test";
import assert from "node:assert/strict";

import {
  createRecognitionAccumulator,
  createRevisionSubmitter,
  createGatewaySession,
  attachDeepgram,
} from "../../src/lib/voice/gateway.js";
import { buildListenQuery, resolveVoiceSession, createTemporaryKey } from "../../src/lib/server/deepgram.js";
import {
  parseSseChunk,
  translateTextStream,
  validateStreamRequest,
} from "../../src/lib/server/translateStream.js";
import { STREAM_UNSUPPORTED_CODE } from "../../src/lib/server/translateCodes.js";
import {
  createAudioCapture,
  describeCaptureError,
  pickMimeType,
} from "../../src/lib/client/voice/audioCapture.js";
import { openStreamTransport } from "../../src/lib/client/voice/streamingVoice.js";
import {
  mergeTranslationDelta,
  applyLiveDelta,
  readableTranslation,
} from "../../src/lib/client/liveReducer.js";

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

test("S1: an INTERIM recognition result is submitted for translation BEFORE any final marker", async () => {
  const submissions = [];
  const accumulator = createRecognitionAccumulator();
  const submitter = createRevisionSubmitter({
    submit: async ({ revision, text }) => submissions.push({ revision, text }),
  });
  const changed = accumulator.apply({ kind: "results", transcript: "ami bhalo", isFinal: false });
  submitter.push(changed);
  await flush();
  assert.equal(submissions.length, 1, "the first changed hypothesis was submitted at once");
  assert.equal(submissions[0].revision, 1);
  assert.equal(submissions[0].text, "ami bhalo");
  assert.equal(accumulator.confirmedText(), "", "nothing was treated as confirmed recognition");
});

test("S2: a revised hypothesis replaces the provisional text without duplication", async () => {
  const accumulator = createRecognitionAccumulator();
  const submitter = createRevisionSubmitter({ submit: async () => {} });
  submitter.push(accumulator.apply({ kind: "results", transcript: "ami", isFinal: false }));
  submitter.push(accumulator.apply({ kind: "results", transcript: "ami bhalo", isFinal: false }));
  await flush();
  assert.equal(accumulator.full(), "ami bhalo", "the draft was REPLACED, not appended");
  assert.equal(submitter.revision, 2, "each change is its own monotonic revision");
  assert.equal(
    submitter.push(accumulator.apply({ kind: "results", transcript: "ami bhalo", isFinal: false })),
    null,
    "an unchanged hypothesis is not resubmitted"
  );
});

test("S3: is_final reconciles the portion once; repeated phrases are preserved", () => {
  const accumulator = createRecognitionAccumulator();
  accumulator.apply({ kind: "results", transcript: "yes", isFinal: true });
  accumulator.apply({ kind: "results", transcript: "yes", isFinal: true });
  assert.equal(accumulator.confirmedText(), "yes yes", "a legitimately repeated phrase survives");
  accumulator.apply({ kind: "results", transcript: "hold", isFinal: false });

  assert.equal(accumulator.full(), "yes yes hold");
  accumulator.apply({ kind: "results", transcript: "hold", isFinal: true });
  assert.equal(accumulator.full(), "yes yes hold", "the finalised portion is not duplicated");
});

test("S4: the gateway session submits audio-driven revisions through the live service", async () => {
  const socket = fakeSocket();
  const snapshots = [];
  const session = createGatewaySession({
    service: { applySnapshot: async (args) => snapshots.push(args) },
    sessionId: "S-gw",
    senderId: "sender",
    receiverId: "receiver",
    language: "bn",
    model: "nova-3",
    apiKey: "server-only-key",
    WebSocketImpl: function () {
      return socket;
    },
  });
  socket.onopen();
  assert.equal(session.pushAudio(Buffer.from("audio-1")), true, "audio is forwarded while recording");
  socket.emit({ type: "Results", is_final: false, channel: { alternatives: [{ transcript: "hello" }] } });
  await flush();
  assert.equal(snapshots.length, 1, "the interim text reached the service immediately");
  assert.equal(snapshots[0].originalText, "", "confirmed transcript stays empty for a hypothesis");
  assert.equal(snapshots[0].provisionalText, "hello", "and the hypothesis is marked provisional");
  socket.emit({ type: "Results", is_final: true, channel: { alternatives: [{ transcript: "hello there" }] } });
  await flush();
  assert.equal(snapshots[1].originalText, "hello there", "is_final commits the text");
  assert.equal(snapshots[1].provisionalText, "", "the hypothesis is consumed exactly once");
  session.stop();
  assert.ok(
    socket.sent.some((m) => String(m).includes("Finalize")),
    "Stop asks Deepgram to flush remaining results"
  );
});

test("S5: the permanent key stays server-side; an unknown language is refused, never substituted", () => {
  const socket = fakeSocket();
  attachDeepgram({
    apiKey: "server-only-key",
    language: "bn",
    model: "nova-3",
    WebSocketImpl: function (url, protocols) {
      socket.url = url;
      socket.protocols = protocols;
      return socket;
    },
  });
  assert.match(socket.url, /^wss:\/\/api\.deepgram\.com\/v1\/listen\?/, "documented streaming endpoint");
  assert.match(socket.url, /interim_results=true/, "interim results are requested");
  assert.match(socket.url, /language=bn/, "the SERVER-chosen language tag is used");
  assert.deepEqual(socket.protocols, ["token", "server-only-key"], "the token subprotocol carries the key");
  assert.doesNotMatch(socket.url, /server-only-key/, "the key is never in the URL");

  const guard = resolveVoiceSession({ senderLanguage: "xx-invented", receiverLanguage: "en" });
  assert.equal(guard.ok, false);
  assert.equal(guard.code, "unknown_language", "an unknown language is refused, never substituted");
  assert.match(guard.reason, /registry/i, "with an actionable registry reason");
  const unverified = resolveVoiceSession({ senderLanguage: "ru", receiverLanguage: "en" });
  assert.equal(unverified.ok, false, "an unverified streaming language is also refused");
  assert.equal(unverified.code, "unsupported_language");
  const supported = resolveVoiceSession({ senderLanguage: "bn", receiverLanguage: "en" });
  assert.equal(supported.ok, true);
  assert.equal(supported.recognition.language, "bn");
  assert.equal(supported.targetLanguage, "en", "target comes from the receiver profile");
});

test("S6: containerized audio omits encoding/sample_rate; raw audio requires both", () => {
  const containerized = buildListenQuery({ model: "nova-3", language: "bn", containerized: true });
  assert.doesNotMatch(containerized, /encoding=/);
  assert.doesNotMatch(containerized, /sample_rate=/);
  const raw = buildListenQuery({
    model: "nova-3",
    language: "bn",
    containerized: false,
    encoding: "linear16",
    sampleRate: 16000,
  });
  assert.match(raw, /encoding=linear16/);
  assert.match(raw, /sample_rate=16000/);
});

test("S7: temporary credentials are minted server-side and never expose the key", async () => {
  let seen = null;
  const grant = await createTemporaryKey({
    config: { apiKey: "server-only-key", restBase: "https://api.deepgram.com", tokenTtlSeconds: 30 },
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return {
        ok: true,
        text: async () => JSON.stringify({ access_token: "jwt-short-lived", expires_in: 30 }),
      };
    },
  });
  assert.equal(grant.ok, true);
  assert.equal(grant.accessToken, "jwt-short-lived");
  assert.match(seen.url, /\/v1\/auth\/grant$/);
  assert.match(seen.init.headers.Authorization, /^Token server-only-key$/);
  assert.match(seen.init.body, /"ttl_seconds":30/);
});

test("S8: SSE translation output is parsed incrementally (deltas, not one buffered body)", () => {
  const first = parseSseChunk(
    'data: {"choices":[{"delta":{"content":"ha"}}]}\n\ndata: {"choices":[{"delta":{"content":"i"}}]}\n\n'
  );
  assert.deepEqual(first.deltas, ["ha", "i"], "each provider chunk yields a delta");
  assert.equal(first.done, false);
  const split = parseSseChunk('data: {"choices":[{"delta":{"content":"par');
  assert.deepEqual(split.deltas, [], "a partial frame is retained, not mis-parsed");
  assert.match(split.rest, /"par/);
  assert.equal(parseSseChunk("data: [DONE]\n\n").done, true);
  assert.equal(validateStreamRequest("", "bn", "en").ok, false);
  assert.equal(validateStreamRequest("hi", "bn", "bn").sameLanguage, true);
});

test("S9: a provider that returns no stream is reported, never called token streaming", async () => {
  const originalKey = process.env.OPENROUTER_API_KEY;
  const originalFetch = globalThis.fetch;
  process.env.OPENROUTER_API_KEY = "test-key";
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    body: null,
  });
  try {
    await assert.rejects(
      () => translateTextStream("hello", "bn", "en"),
      (error) => error.code === STREAM_UNSUPPORTED_CODE
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalKey;
  }
});

test("S10: receiver deltas are ordered; a new attempt replaces and an obsolete one never regresses", () => {
  let cur = mergeTranslationDelta(null, { revision: 2, attemptId: "a1", seq: 1, text: "ha" });
  cur = mergeTranslationDelta(cur, { revision: 2, attemptId: "a1", seq: 2, text: "hai" });
  assert.equal(cur.text, "hai");
  cur = mergeTranslationDelta(cur, { revision: 2, attemptId: "a1", seq: 1, text: "ha" });
  assert.equal(cur.text, "hai", "an out-of-order delta is ignored");
  cur = mergeTranslationDelta(cur, { revision: 3, attemptId: "a2", seq: 1, text: "hello there" });
  assert.equal(cur.text, "hello there", "a new attempt REPLACES the old partial output");
  cur = mergeTranslationDelta(cur, { revision: 2, attemptId: "a1", seq: 9, text: "stale" });
  assert.equal(cur.text, "hello there", "an older revision cannot overwrite newer output");

  const messages = [{ _id: "m1", kind: "live", liveState: "live", translation: {}, segments: [] }];
  const next = applyLiveDelta(messages, { messageId: "m1", revision: 4, attemptId: "a3", seq: 1, text: "streamed" });
  assert.equal(next.length, 1, "still ONE evolving bubble");
  assert.equal(readableTranslation(next[0]), "streamed", "the partial translation is readable before completion");
  const done = applyLiveDelta(next, {
    messageId: "m1",
    revision: 4,
    attemptId: "a3",
    seq: 0,
    text: "streamed done",
    done: true,
  });
  assert.equal(readableTranslation(done[0]), "streamed done");
});



test("S11: audio chunks leave the browser DURING recording, and capture is released on Stop", async () => {
  const chunks = [];
  const tracks = [];
  const recorder = {
    state: "inactive",
    mimeType: "audio/webm;codecs=opus",
    start() {
      this.state = "recording";
    },
    stop() {
      this.state = "inactive";
      this.onstop && this.onstop();
    },
  };
  const capture = createAudioCapture({
    mediaDevices: {
      getUserMedia: async () => {
        const track = { stop: () => tracks.push("stopped") };
        return { getTracks: () => [track] };
      },
    },
    MediaRecorderImpl: function () {
      return recorder;
    },
    isTypeSupported: () => true,
    onChunk: (chunk) => chunks.push(chunk),
    timesliceMs: 250,
  });
  const started = await capture.start();
  assert.equal(started.ok, true);
  assert.equal(started.containerized, true, "containerized audio for Deepgram");
  recorder.ondataavailable({ data: { size: 128 } });
  recorder.ondataavailable({ data: { size: 128 } });
  assert.equal(chunks.length, 2, "audio is emitted while recording (never only after Stop)");
  capture.stop();
  assert.equal(tracks.length, 1, "the microphone track is released on Stop");
  assert.equal(pickMimeType(() => true), "audio/webm;codecs=opus");
});

test("S12: capture/permission failures are distinguished and never restart capture", async () => {
  const permission = Object.assign(new Error("denied"), { name: "NotAllowedError" });
  const described = describeCaptureError(permission);
  assert.equal(described.code, "permission_denied");
  assert.equal(described.terminal, true);
  assert.match(described.message, /permission/i);

  const errors = [];
  let starts = 0;
  const capture = createAudioCapture({
    mediaDevices: {
      getUserMedia: async () => {
        starts += 1;
        throw permission;
      },
    },
    MediaRecorderImpl: function () {
      return {};
    },
    isTypeSupported: () => true,
    onError: (e) => errors.push(e),
  });
  const result = await capture.start();
  assert.equal(result.ok, false);
  assert.equal(errors[0].code, "permission_denied");
  assert.equal(starts, 1, "no silent retry/restart after a permission failure");
});

test("S13: the transport uses the server-chosen mode and stops with documented semantics", async () => {
  const gatewaySocket = fakeSocket();
  const gateway = await openStreamTransport({
    apiFetch: async () => ({
      data: {
        transport: "gateway",
        gatewayUrl: "wss://gw.example/voice?sessionId=s1",
        language: "bn",
        model: "nova-3",
      },
    }),
    sessionId: "s1",
    receiverId: "r1",
    WebSocketImpl: function () {
      return gatewaySocket;
    },
  });
  assert.equal(gateway.mode, "gateway");
  assert.equal(gateway.language, "bn", "the recognizer language came from the server");
  gateway.sendAudio(Buffer.from("a"));
  assert.equal(gatewaySocket.sent.length, 1, "audio flows to the gateway");
  gateway.stop();
  assert.ok(String(gatewaySocket.sent[1]).includes("stop"));

  const directSocket = fakeSocket();
  const direct = await openStreamTransport({
    apiFetch: async () => ({
      data: {
        transport: "deepgram-direct",
        listenUrl: "wss://api.deepgram.com/v1/listen?model=nova-3&language=bn",
        token: "jwt",
        language: "bn",
        model: "nova-3",
      },
    }),
    sessionId: "s2",
    receiverId: "r1",
    WebSocketImpl: function (url, protocols) {
      directSocket.url = url;
      directSocket.protocols = protocols;
      return directSocket;
    },
  });
  assert.equal(direct.mode, "deepgram-direct");
  direct.stop();
  assert.ok(String(directSocket.sent[0]).includes("Finalize"), "Stop finalizes the provider stream");
  direct.close();
  assert.ok(String(directSocket.sent[1]).includes("CloseStream"), "and then closes it");
});
