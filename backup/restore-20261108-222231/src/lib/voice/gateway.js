// Authenticated voice gateway (deployment-compatible transport).
//
// WHY A GATEWAY: Vercel Functions cannot host a persistent WebSocket server, and the
// permanent Deepgram key must never reach the browser. This gateway runs as its OWN
// long-lived process (`node scripts/voice-gateway.mjs`):
//   browser --(our Firebase ID token, WebSocket)--> gateway --(permanent key)--> Deepgram
//
// Audio is forwarded WHILE recording (never buffered into a file) and nothing is stored
// by us: Deepgram's own retention settings govern provider-side handling.
//
// The gateway turns Deepgram results into CUMULATIVE source revisions and submits each
// changed revision through the SAME live service the app uses (applySnapshot), so
// recognition-final markers reconcile content but NEVER gate sharing.
import { CONTROL, buildListenUrl, deepgramConfig, parseStreamMessage } from "../server/deepgram.js";

// Cumulative transcript accumulator driven by Deepgram streaming events.
// - interim guesses REPLACE the current provisional hypothesis;
// - `is_final` results commit that portion ONCE (provider result identity/order), so no
//   word is duplicated and a legitimately repeated phrase is preserved.
export const createRecognitionAccumulator = () => {
  let confirmed = "";
  let interim = "";
  let committedSegments = 0;

  const snapshot = () => ({
    confirmed,
    interim,
    combined: [confirmed, interim].filter(Boolean).join(" ").trim(),
    committedSegments,
  });

  return {
    snapshot,
    // Returns the changed cumulative text, or null when nothing changed.
    apply(message) {
      if (!message || message.kind !== "results") return null;
      const text = String(message.transcript || "").replace(/\s+/g, " ").trim();
      let changed = false;
      if (message.isFinal) {
        if (text) {
          confirmed = confirmed ? `${confirmed} ${text}` : text;
          committedSegments += 1;
          changed = true;
        }
        if (interim) {
          interim = "";
          changed = true;
        }
      } else if (text !== interim) {
        interim = text;
        changed = true;
      }
      return changed ? [confirmed, interim].filter(Boolean).join(" ").trim() : null;
    },
    provisional: () => interim,
    full: () => [confirmed, interim].filter(Boolean).join(" ").trim(),
    confirmedText: () => confirmed,
  };
};

// Revision assignment + submission. Every CHANGED cumulative revision is submitted
// immediately (no timer, no sentence gate); the live service coalesces provider work.
export const createRevisionSubmitter = ({ submit, minChars = 1 } = {}) => {
  let revision = 0;
  let last = "";
  return {
    get revision() {
      return revision;
    },
    push(text) {
      const clean = String(text || "").trim();
      if (clean.length < minChars || clean === last) return null;
      last = clean;
      revision += 1;
      const current = revision;
      return Promise.resolve(submit({ revision: current, text: clean })).catch(() => null);
    },
  };
};

// Deepgram socket adapter. Injectable so the whole composition is testable offline.
export const attachDeepgram = ({
  apiKey,
  language,
  model,
  containerized = true,
  WebSocketImpl,
  onMessage = () => {},
  onOpen = () => {},
  onError = () => {},
  onClose = () => {},
  keepAliveMs = 5000,
  config = deepgramConfig(),
} = {}) => {
  const url = buildListenUrl({ config, language, model, containerized });
  // The permanent key is used here ONLY (server process). Browsers use the gateway or a
  // short-lived token; this subprotocol form is the documented Deepgram JS client style.
  const socket = new WebSocketImpl(url, ["token", apiKey]);
  let keepAlive = null;
  socket.onopen = () => {
    keepAlive = setInterval(() => {
      try {
        socket.send(CONTROL.KEEP_ALIVE);
      } catch {
        // ignore
      }
    }, keepAliveMs);
    // Never let the keep-alive timer hold the process open (important for the gateway
    // process shutdown and for offline tests).
    if (keepAlive && typeof keepAlive.unref === "function") keepAlive.unref();
    onOpen();
  };
  socket.onmessage = (event) => {
    let parsed = null;
    try {
      parsed = typeof event.data === "string" ? JSON.parse(event.data) : event.data;
    } catch {
      parsed = null;
    }
    if (parsed) onMessage(parsed);
  };
  socket.onerror = () => onError({ code: "recognition_transport_error" });
  socket.onclose = (event) => {
    if (keepAlive) clearInterval(keepAlive);
    keepAlive = null;
    onClose({ code: (event && event.code) || 0 });
  };
  return {
    send: (chunk) => {
      try {
        socket.send(chunk);
        return true;
      } catch {
        return false;
      }
    },
    // Documented stop semantics: Finalize asks for remaining results, then CloseStream
    // closes once Deepgram has flushed them.
    stop: () => {
      try {
        socket.send(CONTROL.FINALIZE);
      } catch {
        // ignore
      }
    },
    close: () => {
      try {
        socket.send(CONTROL.CLOSE);
      } catch {
        // ignore
      }
      try {
        socket.close(1000, "client_stop");
      } catch {
        // ignore
      }
      if (keepAlive) clearInterval(keepAlive);
      keepAlive = null;
    },
  };
};

// ONE recording ⇄ ONE Deepgram stream ⇄ ONE live session (one evolving bubble).
export const createGatewaySession = ({
  service,
  sessionId,
  senderId,
  receiverId,
  language,
  model,
  apiKey,
  WebSocketImpl,
  publishStatus = () => {},
  config = deepgramConfig(),
}) => {
  const accumulator = createRecognitionAccumulator();
  const submitter = createRevisionSubmitter({
    submit: async ({ revision, text }) => {
      // The SAME live service the app uses: one evolving bubble, authoritative server
      // languages, coalesced translation with streaming publication.
      await service.applySnapshot({
        senderId,
        sessionId,
        revision,
        originalText: accumulator.confirmedText(),
        provisionalText: accumulator.provisional(),
      });
      publishStatus({ kind: "submitted", revision, chars: text.length });
    },
  });

  // The SENDER's own live transcript goes back to the sender's browser so the composer's
  // live area updates while speaking (interim included). Content-free otherwise.
  const publishTranscript = () => {
    const snap = accumulator.snapshot();
    publishStatus({
      kind: "transcript",
      interim: snap.combined,
      confirmed: snap.confirmed,
      provisional: snap.interim,
      revision: submitter.revision,
    });
  };
  const stream = attachDeepgram({
    apiKey,
    language,
    model,
    WebSocketImpl,
    config,
    onOpen: () => publishStatus({ kind: "recognition_open" }),
    onError: (error) => publishStatus({ kind: "recognition_error", code: error.code }),
    onMessage: (message) => {
      // Deepgram frames are PARSED first: the accumulator works on the normalized shape
      // (kind/isFinal/transcript), never on the raw provider JSON.
      const parsed = parseStreamMessage(message);
      if (parsed.kind !== "results") {
        if (parsed.kind === "utterance_end" || parsed.kind === "speech_started") {
          publishStatus({ kind: parsed.kind });
        }
        return;
      }
      const changed = accumulator.apply(parsed);
      if (changed) {
        publishTranscript();
        submitter.push(changed);
      }
    },
    onClose: (info) => publishStatus({ kind: "recognition_closed", code: info.code }),
  });
  return {
    receiverId,
    pushAudio: (chunk) => stream.send(chunk),
    stop: () => stream.stop(),
    close: () => stream.close(),
    transcript: () => accumulator.full(),
    provisional: () => accumulator.provisional(),
    revision: () => submitter.revision,
  };
};

