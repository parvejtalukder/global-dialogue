import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  try {
    const { uid: firebaseUid } = await verifyFirebaseToken(request);
    const db = await getDB();
    const users = db.collection("users");

    const currentUser = await users.findOne({ firebaseUid });

    if (!currentUser) {
      throw new ApiError(
        404,
        "User profile not found in the database."
      );
    }

    const filteredUsers = await users
      .find(
        {
          _id: { $ne: currentUser._id },
          status: "active",
        },
        {
          projection: {
            displayName: 1,
            email: 1,
            photoURL: 1,
            bio: 1,
            role: 1,
            language: 1,
            status: 1,
          },
        }
      )
      .toArray();

    return json({
      success: true,
      message: "Users retrieved successfully.",
      users: filteredUsers,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
