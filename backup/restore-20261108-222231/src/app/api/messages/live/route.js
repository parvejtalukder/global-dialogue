import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";
import {
  checkRequestLimit,
  MAX_ACTIVE_SESSIONS,
} from "@/lib/server/request-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });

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
    if (!limit.allowed) {
      throw new ApiError(429, "Too many requests. Please slow down.");
    }
    const service = svc();
    await service.recoverStale().catch(() => {});
    const active = await service.listActive({ senderId: sender._id });
    if (
      active.length >= MAX_ACTIVE_SESSIONS &&
      !active.some((d) => d.sessionId === sessionId)
    ) {
      throw new ApiError(429, "Too many active live sessions.");
    }
    const doc = await service.startSession({
      sender,
      receiverId,
      sessionId,
      senderLanguage: sender.language || null,
      receiverLanguage: receiver.language || null,
    });
    return json({ success: true, data: publicLiveMessage(doc) }, 201);
  } catch (error) {
    return handleApiError(error);
  }
}

export async function GET(request) {
  try {
    const { uid } = await verifyFirebaseToken(request);
    const sender = await (await getDB())
      .collection("users")
      .findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");
    const service = svc();
    await service.recoverStale().catch(() => {});
    const docs = await service.listActive({ senderId: sender._id });
    return json({ success: true, messages: docs.map(publicLiveMessage) });
  } catch (error) {
    return handleApiError(error);
  }
}
