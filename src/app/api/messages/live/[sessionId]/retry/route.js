import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// MUST be a static literal (Next.js validates segment config statically). The retried final
// translation is completed WITHIN this invocation (durable on serverless), so give it room.
export const maxDuration = 60;

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });
const OK = new Set(["finalizing", "idempotent_final", "in_progress"]);
const STATUS = {
  forbidden: 403,
  not_found: 404,
  retry_exhausted: 429,
  not_retryable: 409,
  // Unusable transcript on an otherwise retryable record (see readTranscript in
  // src/lib/server/live.js): an explicit server-side invariant failure, never a TypeError.
  invalid_state: 500,
};

export async function POST(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const sender = await (await getDB())
      .collection("users")
      .findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");
    const res = await svc().retryTranslation({
      senderId: sender._id,
      sessionId,
      // Complete the retried final translation within THIS request so a serverless freeze
      // after the response cannot lose it (same durability rule as /finalize).
      awaitFinal: true,
    });
    if (OK.has(res.outcome)) {
      return json(
        { success: true, outcome: res.outcome, data: publicLiveMessage(res.doc) },
        200
      );
    }
    return json(
      { success: false, outcome: res.outcome, message: "Retry not applied." },
      STATUS[res.outcome] ?? 409
    );
  } catch (error) {
    return handleApiError(error);
  }
}
