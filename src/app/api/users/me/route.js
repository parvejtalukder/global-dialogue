import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  try {
    const user = await verifyFirebaseToken(request);
    const db = await getDB();

    const profile = await db
      .collection("users")
      .findOne({ firebaseUid: user.uid });

    if (!profile) {
      throw new ApiError(404, "Profile not found.");
    }

    return json({ success: true, user: profile });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PUT(request) {
  try {
    const { uid, email } = await verifyFirebaseToken(request);
    const body = await request.json().catch(() => ({}));
    const { displayName, photoURL } = body;

    if (!uid || !email) {
      throw new ApiError(401, "Authentication required.");
    }

    const usersCollection = (await getDB()).collection("users");

    const existingUser = await usersCollection.findOne({
      $or: [{ firebaseUid: uid }, { email: email }],
    });

    const now = new Date();

    if (!existingUser) {
      const userModel = {
        firebaseUid: uid,
        displayName: displayName || "",
        email,
        photoURL,
        bio: "Give Your Short Bio Here!",
        role: "reader",
        status: "active",
        gender: "",
        language: "",
        phoneNumber: null,
        socialLinks: [],
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
      };

      await usersCollection.insertOne(userModel);

      return json(
        {
          success: true,
          message: "User registered successfully.",
          user: { ...userModel, _id: undefined },
        },
        201
      );
    }

    if (
      existingUser.firebaseUid !== uid ||
      existingUser.email !== email
    ) {
      throw new ApiError(
        409,
        "This email or account is already registered."
      );
    }

    await usersCollection.updateOne(
      { firebaseUid: uid },
      {
        $set: {
          email,
          displayName: displayName ?? existingUser.displayName,
          photoURL: photoURL ?? existingUser.photoURL,
          updatedAt: now,
          lastLoginAt: now,
        },
      }
    );

    const user = await usersCollection.findOne(
      { firebaseUid: uid },
      { projection: { _id: 0 } }
    );

    return json({
      success: true,
      message: "User profile synchronized successfully.",
      user,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
