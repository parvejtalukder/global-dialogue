import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import {
  createLiveService,
  LIVE_MAX_TEXT,
  PREVIEW_MAX_TEXT,
  publicLiveMessage,
} from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });

// POST /api/messages/live/:sessionId/preview
// PROVISIONAL live preview: a bounded, replaceable translation of the UNCOMMITTED
// tail, so the receiver sees translated text WHILE the sender is still speaking â€”
// even on engines that delay `isFinal`. It is never the confirmed transcript: it is
// stored in its own single replaceable slot and superseded by segments/Final.
export async function POST(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const body = await request.json().catch(() => ({}));

    const revision = Number(body.revision);
    const provisionalText = typeof body.provisionalText === "string" ? body.provisionalText : "";
    // Bounded prior context (source side only) â€” never the whole transcript.
    const context = typeof body.context === "string" ? body.context.slice(-600) : "";

    if (!Number.isInteger(revision) || revision < 1) {
      throw new ApiError(400, "Invalid revision.");
    }
    if (!provisionalText.trim() || provisionalText.length > PREVIEW_MAX_TEXT || provisionalText.length > LIVE_MAX_TEXT) {
      throw new ApiError(400, "Invalid provisional text.");
    }

    const sender = await (await getDB()).collection("users").findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");

    const res = await svc().applyPreview({
      senderId: sender._id,
      sessionId,
      revision,
      provisionalText,
      context,
    });

    if (res.outcome === "accepted" || res.outcome === "stale") {
      return json(
        { success: true, outcome: res.outcome, data: res.doc ? publicLiveMessage(res.doc) : null },
        200
      );
    }
    const STATUS = { not_found: 404, forbidden: 403, not_live: 409, empty: 400, bad_revision: 400 };
    return json(
      { success: false, outcome: res.outcome, state: res.state ?? null },
      STATUS[res.outcome] ?? 409
    );
  } catch (error) {
    return handleApiError(error);
  }
}
