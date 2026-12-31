import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { groupService } from "@/lib/server/groupsFactory";
import { isValidLanguageCode, normalizeLanguage } from "@/lib/shared/language";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function PATCH(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const language = normalizeLanguage(body.language);

    if (!isValidLanguageCode(language)) {
      throw new ApiError(400, "Please provide a valid language code.");
    }

    const { uid: firebaseUid } = await verifyFirebaseToken(request);
    const db = await getDB();

    const result = await db.collection("users").findOneAndUpdate(
      { firebaseUid },
      {
        $set: {
          language,
          updatedAt: new Date(),
        },
      },
      {
        returnDocument: "after",
        projection: {
          _id: 1,
          firebaseUid: 1,
          displayName: 1,
          email: 1,
          language: 1,
          updatedAt: 1,
        },
      }
    );

    if (!result) {
      throw new ApiError(404, "User not found.");
    }

    // Keep room target-language sets in sync with the saved profile language, then
    // drop the in-memory caches so the next live snapshot translates into the new
    // language instead of waiting out the TTL.
    if (result._id) {
      await groupService().onUserLanguageChanged({ userId: result._id, language }).catch(() => {});
    }

    return json({
      success: true,
      message: "Language updated successfully.",
      user: result,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
