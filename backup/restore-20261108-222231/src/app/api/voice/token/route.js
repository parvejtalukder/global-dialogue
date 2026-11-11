import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { createLiveService } from "@/lib/server/live";
import { checkRequestLimit, MAX_ACTIVE_SESSIONS } from "@/lib/server/request-limit";
import {
  buildListenUrl,
  createTemporaryKey,
  deepgramConfig,
  isDeepgramConfigured,
  resolveVoiceSession,
} from "@/lib/server/deepgram";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const svc = () => createLiveService({ getDB, translateText, getIO });

// POST /api/voice/token
//
// Starts (or re-attaches) the live session and hands the browser EITHER
//   - `gatewayUrl` (preferred): an authenticated gateway that proxies audio to
//     Deepgram while the permanent key stays on the server, OR
//   - a SHORT-LIVED Deepgram token (documented /v1/auth/grant flow, TTL 30 s default)
//     plus the streaming URL, when no gateway is configured.
//
// The permanent DEEPGRAM_API_KEY is NEVER returned or logged. Languages are read from
// the SAVED database profiles (sender = recognition, receiver = translation target);
// an unsupported language refuses the session instead of silently switching.
export async function POST(request) {
  try {
    const { uid } = await verifyFirebaseToken(request);
    const body = await request.json().catch(() => ({}));
    const { sessionId, receiverId } = body;
    if (!sessionId || typeof sessionId !== "string" || sessionId.length > 120) {
      throw new ApiError(400, "Invalid session id.");
    }
    if (!receiverId || !ObjectId.isValid(receiverId)) {
      throw new ApiError(400, "Invalid receiver ID.");
    }

    const users = (await getDB()).collection("users");
    const sender = await users.findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");
    const receiver = await users.findOne({ _id: new ObjectId(receiverId) });
    if (!receiver) throw new ApiError(404, "Receiver not found.");
    if (sender._id.equals(receiver._id)) {
      throw new ApiError(400, "Cannot start a live session with yourself.");
    }

    const limit = checkRequestLimit({ userId: sender._id });
    if (!limit.allowed) throw new ApiError(429, "Too many requests. Please slow down.");

    const config = deepgramConfig();
    if (!isDeepgramConfigured()) {
      throw new ApiError(503, "Streaming recognition is not configured on the server.");
    }

    // AUTHORITATIVE LANGUAGES + capability guard (no detection, no substitution).
    const session = resolveVoiceSession({
      senderLanguage: sender.language,
      receiverLanguage: receiver.language,
      config,
    });
    if (!session.ok) {
      return json(
        {
          success: false,
          outcome: session.code,
          scope: session.scope || "recognition",
          message: session.reason,
          requestedLanguage: session.requested || null,
        },
        409
      );
    }

    // Streaming publication is DIRECT-MODE ONLY: in queue mode the provider result is
    // applied by a worker that has no socket, so progressive publication is impossible.
    // Reject EXPLICITLY instead of silently producing a non-streaming experience.
    // Queue flags themselves are NOT changed by this code.
    if (process.env.TRANSLATION_QUEUE === "1") {
      return json(
        {
          success: false,
          outcome: "queue_streaming_unsupported",
          message:
            "Streaming voice is unavailable while the translation queue is enabled: progressive translation publication requires the direct path. Queue configuration was not changed.",
        },
        409
      );
    }

    const service = svc();
    await service.recoverStale().catch(() => {});
    const active = await service.listActive({ senderId: sender._id });
    if (active.length >= MAX_ACTIVE_SESSIONS && !active.some((d) => d.sessionId === sessionId)) {
      throw new ApiError(429, "Too many active live sessions.");
    }
    // ONE evolving bubble: the session document snapshots BOTH languages server-side.
    await service.startSession({
      sender,
      receiverId,
      sessionId,
      senderLanguage: sender.language || null,
      receiverLanguage: receiver.language || null,
    });

    const gatewayBase = process.env.VOICE_GATEWAY_URL || "";
    const common = {
      sessionId,
      model: session.recognition.model,
      // The recognizer language tag and the translation target are SERVER decisions.
      language: session.recognition.language,
      targetLanguage: session.targetLanguage,
      // Containerized browser audio (WebM/Opus) must NOT send encoding/sample_rate.
      containerized: true,
      interimResults: true,
    };

    if (gatewayBase) {
      return json(
        {
          success: true,
          data: {
            ...common,
            transport: "gateway",
            gatewayUrl: `${gatewayBase.replace(/\/$/, "")}/voice?sessionId=${encodeURIComponent(sessionId)}`,
            expiresInSeconds: 0,
          },
        },
        201
      );
    }

    const grant = await createTemporaryKey({ config });
    if (!grant.ok) {
      // Explicit, actionable, and never leaking the key or the provider body.
      throw new ApiError(grant.reason === "not_configured" ? 503 : 502, "Could not obtain a streaming credential.");
    }
    return json(
      {
        success: true,
        data: {
          ...common,
          transport: "deepgram-direct",
          token: grant.accessToken,
          expiresInSeconds: grant.expiresInSeconds,
          listenUrl: buildListenUrl({
            config,
            language: session.recognition.language,
            model: session.recognition.model,
            containerized: true,
          }),
        },
      },
      201
    );
  } catch (error) {
    return handleApiError(error);
  }
}
