// Browser streaming voice TRANSPORT (Deepgram).
//
// Two deployment-compatible modes, chosen by the SERVER (POST /api/voice/token):
//   1. `gateway`         : our authenticated gateway proxies audio to Deepgram with the
//                          server-only key and performs recognition→revision submission
//                          itself (no provider credential in the browser). PREFERRED,
//                          because Vercel Functions cannot host a persistent WebSocket.
//   2. `deepgram-direct` : the browser opens Deepgram with a SHORT-LIVED token (30 s
//                          default) and submits revisions through the app API using the
//                          existing backpressure-correct live pipeline.
//
// In BOTH modes: audio chunks leave the browser WHILE recording, changed interim text is
// shared immediately (no timer, no sentence gate, no is_final requirement), and Stop uses
// the documented Finalize → remaining results → CloseStream semantics.
// Relative import (not the "@/" alias) so this module is directly executable under the
// offline test runner — the same convention the other tested client modules follow.
import { parseStreamMessage } from "../../shared/streamMessages.js";

export const STREAM_DIAG = {
  RECOGNITION_OPEN: "recognition_open",
  RECOGNITION_FIRST_RESULT: "recognition_first_result",
  REVISION_SUBMITTED: "revision_submitted",
  TRANSLATION_FIRST_DELTA: "translation_first_delta",
  RECOGNITION_CLOSED: "recognition_closed",
  RECOGNITION_ERROR: "recognition_error",
  CREDENTIAL_ERROR: "credential_error",
};

// Containerized chunks (WebM/Opus) are sent as BINARY frames; control text as text frames.
export const openStreamTransport = async ({
  apiFetch,
  sessionId,
  receiverId,
  WebSocketImpl = typeof WebSocket !== "undefined" ? WebSocket : null,
  onInterim = () => {},
  onFinal = () => {},
  onStatus = () => {},
  onError = () => {},
  onClose = () => {},
} = {}) => {
  const res = await apiFetch("/voice/token", {
    method: "POST",
    body: JSON.stringify({ sessionId, receiverId }),
  });
  const data = (res && res.data) || null;
  if (!data || !WebSocketImpl) {
    onError({ code: "credential_unavailable" });
    return null;
  }

  if (data.transport === "gateway") {
    const socket = new WebSocketImpl(data.gatewayUrl);
    socket.binaryType = "blob";
    socket.onmessage = (event) => {
      let msg = null;
      try {
        msg = JSON.parse(event.data);
      } catch {
        msg = null;
      }
      if (!msg) return;
      if (msg.type === "error") {
        onError({ code: msg.code || "recognition_error", message: msg.message || "" });
        return;
      }
      // The gateway relays the SENDER'S OWN interim transcript back for the live area.
      if (typeof msg.interim === "string") onInterim(msg.interim);
      if (msg.type === "status") onStatus(msg);
    };
    socket.onerror = () => onError({ code: "recognition_transport_error" });
    socket.onclose = (event) => onClose({ code: (event && event.code) || 0 });
    return {
      mode: "gateway",
      language: data.language,
      model: data.model,
      sendAudio: (chunk) => {
        try {
          socket.send(chunk);
          return true;
        } catch {
          return false;
        }
      },
      stop: () => {
        try {
          socket.send(JSON.stringify({ type: "stop" }));
        } catch {
          // ignore
        }
      },
      close: () => {
        try {
          socket.close(1000, "client_stop");
        } catch {
          // ignore
        }
        onClose({ code: 1000 });
      },
    };
  }

  // Direct Deepgram: short-lived token, containerized audio (no encoding parameters).
  const socket = new WebSocketImpl(data.listenUrl, ["token", data.token]);
  socket.binaryType = "arraybuffer";
  socket.onmessage = (event) => {
    const parsed = parseStreamMessage(event.data);
    if (parsed.kind === "results") {
      if (parsed.isFinal) onFinal(parsed);
      else onInterim(parsed.transcript);
    }
    onStatus({ kind: parsed.kind, isFinal: Boolean(parsed.isFinal) });
  };
  socket.onerror = () => onError({ code: "recognition_transport_error" });
  socket.onclose = (event) => onClose({ code: (event && event.code) || 0 });
  return {
    mode: "deepgram-direct",
    language: data.language,
    model: data.model,
    expiresInSeconds: data.expiresInSeconds,
    sendAudio: (chunk) => {
      try {
        socket.send(chunk);
        return true;
      } catch {
        return false;
      }
    },
    // Documented stop semantics: Finalize drains the remaining results.
    stop: () => {
      try {
        socket.send(JSON.stringify({ type: "Finalize" }));
      } catch {
        // ignore
      }
    },
    close: () => {
      try {
        socket.send(JSON.stringify({ type: "CloseStream" }));
      } catch {
        // ignore
      }
      try {
        socket.close(1000, "client_stop");
      } catch {
        // ignore
      }
    },
  };
};

// Compose capture + transport + (DEEPGRAM-DIRECT only) the existing backpressure-correct
// pipeline. In GATEWAY mode the gateway itself submits every revision, so the client only
// renders the transcript and must NOT submit a second copy.
export const createStreamingVoice = ({
  apiFetch,
  sessionId,
  receiverId,
  captureFactory,
  transportFactory = openStreamTransport,
  WebSocketImpl,
  onTranscript = () => {},
  onInterim = () => {},
  onDelivery = () => {},
  onError = () => {},
  onEnd = () => {},
} = {}) => {
  let transport = null;
  let pipeline = null;
  let stopped = false;
  let stopping = false;
  let finalized = false;
  let confirmed = "";
  let interim = "";
  let mode = "";

  const capture = captureFactory({
    onChunk: (chunk) => {
      if (!transport) return;
      // Audio leaves the browser HERE, while recording (never only after Stop). Even the
      // FINAL chunk produced by MediaRecorder.stop() is sent BEFORE provider finalization.
      transport.sendAudio(chunk);
    },
    onError: (described) => {
      stopped = true;
      onError(described);
      transport?.close?.();
      onEnd({ reason: "capture_error", code: described.code });
    },
    onStop: () => {
      // The recorder has flushed its remaining data (onChunk already forwarded it), so it
      // is now safe to Finalize the provider stream and then close it.
      if (!finalized && transport) {
        finalized = true;
        transport.stop();
      }
      onEnd({ reason: stopping ? "client_stop" : "capture_ended" });
    },
  });

  const ownsSubmission = () => mode === "deepgram-direct";

  return {
    async start() {
      stopped = false;
      transport = await transportFactory({
        apiFetch,
        sessionId,
        receiverId,
        WebSocketImpl,
        onInterim: (text) => {
          interim = String(text || "");
          onInterim(interim);
          // A changed hypothesis is shared IMMEDIATELY (direct mode owns submission).
          if (ownsSubmission()) pipeline?.pushEvent({ finals: [], hypothesis: interim });
        },
        onFinal: (result) => {
          const text = String((result && result.transcript) || "").trim();
          if (text) confirmed = confirmed ? `${confirmed} ${text}` : text;
          interim = "";
          onInterim("");
          onTranscript(confirmed);
          if (ownsSubmission()) pipeline?.pushEvent({ finals: [{ index: 0, text }], hypothesis: "" });
        },
        // The gateway reports the SENDER's own transcript (interim + confirmed), which is
        // what Stop later reconciles: the client never has to guess.
        onStatus: (status) => {
          if (status && status.kind === "transcript") {
            confirmed = String(status.confirmed || "");
            interim = String(status.provisional || "");
            onTranscript(confirmed);
            onInterim(interim);
          }
          onDelivery({ phase: "status", ...status });
        },
        onError: (error) => {
          onError(error);
          onDelivery({ phase: STREAM_DIAG.RECOGNITION_ERROR, code: error.code });
        },
        onClose: (info) => {
          onDelivery({ phase: STREAM_DIAG.RECOGNITION_CLOSED, code: (info && info.code) || 0 });
          onEnd({ reason: "recognition_closed" });
        },
      });
      if (!transport) {
        onEnd({ reason: "credential_unavailable" });
        return { ok: false, reason: "credential_unavailable" };
      }
      mode = transport.mode;
      onDelivery({ phase: STREAM_DIAG.RECOGNITION_OPEN, mode });
      const started = await capture.start();
      if (!started.ok) {
        transport.close?.();
        return started;
      }
      return { ok: true, mode, language: transport.language, model: transport.model };
    },
    // Stop = stop capture FIRST (its final chunk is forwarded by onChunk), then Finalize
    // the provider stream from the capture onStop callback, so no captured audio is lost.
    stop() {
      stopping = true;
      if (stopped) return;
      capture.stop();
      // Bounded fallback: if the recorder never reports onstop, finalize anyway.
      if (!finalized) {
        setTimeout(() => {
          if (!finalized && transport) {
            finalized = true;
            transport.stop();
          }
        }, 500);
      }
    },
    close() {
      stopped = true;
      stopping = true;
      capture.stop();
      if (!finalized && transport) {
        finalized = true;
        transport.stop();
      }
      transport?.close?.();
    },
    transcript: () => confirmed,
    provisional: () => interim,
    mode: () => mode,
    ownsSubmission,
    // The hook attaches the SAME tested live pipeline (one submission path).
    attachPipeline: (instance) => {
      pipeline = instance;
    },
  };
};
