import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, LIVE_MAX_TEXT, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });
const STATUS = {
  stale: 409,
  conflict: 409,
  not_live: 409,
  forbidden: 403,
  not_found: 404,
};

export async function PATCH(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const body = await request.json().catch(() => ({}));
    const revision = Number(body.revision);
    const originalText = typeof body.originalText === "string" ? body.originalText : "";
    // The unstable hypothesis is a SEPARATE field: it can never become confirmed text.
    const provisionalText = typeof body.provisionalText === "string" ? body.provisionalText : "";
    if (!Number.isInteger(revision) || revision < 1) {
      throw new ApiError(400, "Invalid revision.");
    }
    if (originalText.length > LIVE_MAX_TEXT) {
      throw new ApiError(413, "Transcript too long.");
    }
    if (provisionalText.length > LIVE_MAX_TEXT) {
      throw new ApiError(413, "Provisional transcript too long.");
    }
    const sender = await (await getDB())
      .collection("users")
      .findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");

    const res = await svc().applySnapshot({
      senderId: sender._id,
      sessionId,
      revision,
      originalText,
      provisionalText,
    });

    if (res.outcome === "accepted" || res.outcome === "idempotent") {
      return json(
        { success: true, outcome: res.outcome, data: publicLiveMessage(res.doc) },
        200
      );
    }
    return json(
      { success: false, outcome: res.outcome, message: "Snapshot not applied." },
      STATUS[res.outcome] ?? 409
    );
  } catch (error) {
    return handleApiError(error);
  }
}

// Authoritative session status for bounded recovery (also covers missed events).
export async function GET(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const sender = await (await getDB())
      .collection("users")
      .findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");
    const doc = await svc().getSession({ senderId: sender._id, sessionId });
    if (!doc) throw new ApiError(404, "Session not found.");
    return json({ success: true, data: publicLiveMessage(doc) });
  } catch (error) {
    return handleApiError(error);
  }
}
