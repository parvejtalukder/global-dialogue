// Long-lived voice gateway process.
//   node --env-file=.env scripts/voice-gateway.mjs
//
// It authenticates the browser with OUR Firebase ID token (never the Deepgram key),
// verifies the participant pair server-side, then proxies audio to Deepgram with the
// server-only credential. Deploy it on any host that supports long-lived WebSockets
// (Vercel Functions do NOT); point VOICE_GATEWAY_URL at it from the Next.js app.
import { WebSocketServer } from "ws";
import { getDB } from "../src/lib/server/db.js";
import { authenticateIdToken } from "../src/lib/server/wsAuth.js";
import { createLiveService } from "../src/lib/server/live.js";
import { translateText } from "../src/lib/server/translate.js";
import { translateTextStream } from "../src/lib/server/translateStream.js";
import { getIO } from "../src/lib/server/socket.js";
import { deepgramConfig, isDeepgramConfigured, resolveVoiceSession } from "../src/lib/server/deepgram.js";
import { createGatewaySession } from "../src/lib/voice/gateway.js";
import { ObjectId } from "mongodb";

const PORT = Number(process.env.VOICE_GATEWAY_PORT || 8787);
const MAX_SESSION_MS = Number(process.env.MAX_SESSION_MS || 600000);

const main = async () => {
  const config = deepgramConfig();
  if (!isDeepgramConfigured()) {
    console.error("[voice-gateway] DEEPGRAM_API_KEY is not set; refusing to start.");
    process.exit(1);
  }
  const wss = new WebSocketServer({ port: PORT });
  console.log(`[voice-gateway] listening on :${PORT}`);

  wss.on("connection", async (ws, request) => {
    const url = new URL(request.url, "http://localhost");
    const token = url.searchParams.get("token") || "";
    const sessionId = (url.searchParams.get("sessionId") || "").slice(0, 120);
    let user = null;
    try {
      user = await authenticateIdToken(token);
    } catch {
      user = null;
    }
    if (!user || !sessionId) {
      ws.close(4401, "unauthorized");
      return;
    }

    // AUTHORIZATION + AUTHORITATIVE LANGUAGES, server-side from the saved profiles.
    const db = await getDB();
    const sender = await db.collection("users").findOne({ firebaseUid: user.uid || user.user_id });
    const session = sender
      ? await db.collection("messages").findOne({ sessionId, senderId: sender._id })
      : null;
    if (!sender || !session) {
      ws.close(4404, "unknown_session");
      return;
    }
    const receiver = await db.collection("users").findOne({ _id: new ObjectId(session.receiverId) });
    const resolved = resolveVoiceSession({
      senderLanguage: sender.language,
      receiverLanguage: receiver && receiver.language,
      config,
    });
    if (!resolved.ok) {
      ws.send(JSON.stringify({ type: "error", code: resolved.reason, message: resolved.message }));
      ws.close(4409, resolved.reason);
      return;
    }

    const service = createLiveService({
      getDB,
      translateText,
      streamTranslate: translateTextStream,
      getIO,
    });
    const gateway = createGatewaySession({
      service,
      sessionId,
      senderId: sender._id,
      receiverId: session.receiverId,
      language: resolved.recognition.language,
      model: resolved.recognition.model,
      apiKey: config.apiKey,
      WebSocketImpl: WebSocket,
      publishStatus: (status) => {
        // Content-free diagnostics only (no audio, transcript, translation or tokens).
        try {
          ws.send(JSON.stringify({ type: "status", ...status }));
        } catch {
          // ignore
        }
      },
    });

    const hardStop = setTimeout(() => gateway.close(), MAX_SESSION_MS);
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        // Control message (never audio).
        try {
          const msg = JSON.parse(String(data));
          if (msg.type === "stop") gateway.stop();
          if (msg.type === "close") gateway.close();
        } catch {
          // ignore
        }
        return;
      }
      gateway.pushAudio(data);
    });
    ws.on("close", () => {
      clearTimeout(hardStop);
      gateway.close();
    });
    ws.send(JSON.stringify({ type: "ready", language: resolved.recognition.language, model: resolved.recognition.model }));
  });
};

main().catch((error) => {
  console.error("[voice-gateway] fatal", error && error.message);
  process.exit(1);
});
