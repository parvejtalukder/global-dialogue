import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, LIVE_MAX_TEXT, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// The corrected transcript is re-translated WITHIN this invocation (durable on serverless).
export const maxDuration = 60;

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });
const STATUS = {
  forbidden: 403,
  not_found: 404,
  stale: 409,
  not_correctable: 409,
  // Unusable transcript on a correctable record (see readTranscript in
  // src/lib/server/live.js): an explicit server-side invariant failure, never a TypeError.
  invalid_state: 500,
};

export async function POST(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const body = await request.json().catch(() => ({}));
    const revision = Number(body.revision);
    const originalText = typeof body.originalText === "string" ? body.originalText : "";
    if (!Number.isInteger(revision) || revision < 1) {
      throw new ApiError(400, "Invalid revision.");
    }
    if (!originalText.trim()) {
      throw new ApiError(400, "Corrected text is required.");
    }
    if (originalText.length > LIVE_MAX_TEXT) {
      throw new ApiError(413, "Transcript too long.");
    }
    const sender = await (await getDB())
      .collection("users")
      .findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");
    const res = await svc().correctTranscript({
      senderId: sender._id,
      sessionId,
      revision,
      originalText: originalText.trim(),
      // Complete the re-translation within THIS request (same durability rule as /finalize).
      awaitFinal: true,
    });
    if (res.outcome === "finalizing") {
      return json(
        { success: true, outcome: res.outcome, data: publicLiveMessage(res.doc) },
        200
      );
    }
    return json(
      { success: false, outcome: res.outcome, message: "Correction not applied." },
      STATUS[res.outcome] ?? 409
    );
  } catch (error) {
    return handleApiError(error);
  }
}
