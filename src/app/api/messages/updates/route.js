import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { listMissedMessages, publicCatchupMessage } from "@/lib/server/messageUpdates";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/messages/updates?since=<iso>&limit=<n>
// Bounded recovery of DM updates missed while disconnected (participant-only).
export async function GET(request) {
  try {
    const { uid } = await verifyFirebaseToken(request);
    const db = await getDB();
    const me = await db.collection("users").findOne({ firebaseUid: uid });
    if (!me) throw new ApiError(404, "User not found.");

    const { searchParams } = new URL(request.url);
    const { rows, limit } = await listMissedMessages({
      db,
      userId: me._id,
      since: searchParams.get("since"),
      sinceId: searchParams.get("sinceId"),
      limit: searchParams.get("limit"),
    });

    const messages = rows.map(publicCatchupMessage);
    const last = rows[rows.length - 1];
    return json({
      success: true,
      data: {
        messages,
        limit,
        nextCursor: last ? { updatedAt: last.updatedAt ?? null, id: String(last._id) } : null,
        hasMore: rows.length >= limit,
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
