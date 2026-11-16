import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, LIVE_MAX_TEXT, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// MUST be a static literal (Next.js validates segment config statically). The
// final translation is completed WITHIN this invocation, so give it room; raise
// this literal (or set it in vercel.json `functions`) per plan limits.
export const maxDuration = 60;

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });
const OK = new Set([
  "finalizing",
  "idempotent_final",
  "idempotent_finalizing",
  "cancelled",
  "cancelled_interim_only",
]);
const STATUS = {
  terminal: 409,
  conflict: 409,
  stale: 409,
  interrupted: 409,
  forbidden: 403,
  not_found: 404,
  // The record exists but its transcript is unusable (see readTranscript in
  // src/lib/server/live.js). Reported as an explicit server-side invariant failure -
  // never as an unhandled TypeError - and the session stays recoverable by Retry.
  invalid_state: 500,
};

export async function POST(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const body = await request.json().catch(() => ({}));
    const revision = Number(body.revision);
    const originalText = typeof body.originalText === "string" ? body.originalText : "";
    // The unstable hypothesis is sent SEPARATELY so an interim-only recording is
    // preserved as unconfirmed instead of being reported as "no speech".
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

    const res = await svc().finalizeSession({
      senderId: sender._id,
      sessionId,
      revision,
      originalText,
      provisionalText,
      // Complete the final translation within THIS request so a serverless
      // freeze after the response cannot lose it (queue disabled by default).
      awaitFinal: true,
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
