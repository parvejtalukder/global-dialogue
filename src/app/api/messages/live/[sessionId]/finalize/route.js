import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, LIVE_MAX_TEXT, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const svc = () => createLiveService({ getDB, translateText, getIO });
const OK = new Set(["finalizing", "idempotent_final", "idempotent_finalizing"]);
const STATUS = {
  terminal: 409,
  conflict: 409,
  stale: 409,
  interrupted: 409,
  forbidden: 403,
  not_found: 404,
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
    if (originalText.length > LIVE_MAX_TEXT) {
      throw new ApiError(413, "Transcript too long.");
    }
    const sender = await (await getDB())
      .collection("users")
      .findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");

    const res = await svc().finalizeSession({
      senderId: sender._id,
      sessionId,
      revision,
      originalText,
    });

    if (OK.has(res.outcome)) {
      return json(
        { success: true, outcome: res.outcome, data: publicLiveMessage(res.doc) },
        200
      );
    }
    return json(
      { success: false, outcome: res.outcome, message: "Finalize not applied." },
      STATUS[res.outcome] ?? 409
    );
  } catch (error) {
    return handleApiError(error);
  }
}
