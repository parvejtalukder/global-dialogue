import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, LIVE_MAX_TEXT, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });

// POST /api/messages/live/:sessionId/segment
// PROGRESSIVE per-sentence translation: one committed sentence/segment at a time,
// so sentence 1 can reach the receiver while sentence 2 is still being spoken.
export async function POST(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const body = await request.json().catch(() => ({}));

    const index = Number(body.index);
    const revision = Number(body.revision);
    const text = typeof body.segmentText === "string" ? body.segmentText : "";
    // Bounded prior context (source side only) â€” never the whole transcript.
    const context = typeof body.context === "string" ? body.context.slice(-600) : "";

    if (!Number.isInteger(index) || index < 0 || index > 999) {
      throw new ApiError(400, "Invalid segment index.");
    }
    if (!Number.isInteger(revision) || revision < 1) {
      throw new ApiError(400, "Invalid revision.");
    }
    if (!text.trim() || text.length > LIVE_MAX_TEXT) {
      throw new ApiError(400, "Invalid segment text.");
    }

    const sender = await (await getDB()).collection("users").findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");

    const res = await svc().applySegment({
      senderId: sender._id,
      sessionId,
      index,
      text,
      revision,
      context,
    });

    const OK = new Set(["done", "failed", "idempotent", "queued"]);
    if (OK.has(res.outcome)) {
      return json(
        {
          success: true,
          outcome: res.outcome,
          data: res.doc ? publicLiveMessage(res.doc) : null,
        },
        200
      );
    }
    const STATUS = { not_found: 404, forbidden: 403, not_live: 409, superseded: 409 };
    return json(
      { success: false, outcome: res.outcome, state: res.state ?? null },
      STATUS[res.outcome] ?? 409
    );
  } catch (error) {
    return handleApiError(error);
  }
}
