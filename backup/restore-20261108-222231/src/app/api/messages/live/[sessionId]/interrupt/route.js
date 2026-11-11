import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { createLiveService, publicLiveMessage } from "@/lib/server/live";
import { getIO } from "@/lib/server/socket";
import { translateText } from "@/lib/server/translate";
import { translateTextStream } from "@/lib/server/translateStream";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const svc = () => createLiveService({ getDB, translateText, streamTranslate: translateTextStream, getIO });

// Best-effort interruption. NOT relied on for correctness (the server recovers
// stale sessions). Stop-your-mic happens locally on the client regardless.
export async function POST(request, { params }) {
  try {
    const { sessionId } = await params;
    const { uid } = await verifyFirebaseToken(request);
    const sender = await (await getDB())
      .collection("users")
      .findOne({ firebaseUid: uid });
    if (!sender) throw new ApiError(404, "User not found.");
    const doc = await svc().interruptSession({
      senderId: sender._id,
      sessionId,
    });
    if (!doc) {
      return json({ success: true, outcome: "noop" }, 200);
    }
    return json({ success: true, data: publicLiveMessage(doc) }, 200);
  } catch (error) {
    return handleApiError(error);
  }
}
