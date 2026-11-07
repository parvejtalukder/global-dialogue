import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function PATCH(request) {
  try {
    const body = await request.json().catch(() => ({}));
    const { language } = body;

    if (
      typeof language !== "string" ||
      !/^[a-z]{2,3}$/.test(language)
    ) {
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

    return json({
      success: true,
      message: "Language updated successfully.",
      user: result,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
