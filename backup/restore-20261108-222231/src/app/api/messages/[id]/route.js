import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request, { params }) {
  try {
    const { id: userToChatId } = await params;
    const { uid: firebaseUid } = await verifyFirebaseToken(request);
    const db = await getDB();
    const users = db.collection("users");
    const messages = db.collection("messages");

    if (!ObjectId.isValid(userToChatId)) {
      throw new ApiError(400, "Invalid chat user ID.");
    }

    const currentUser = await users.findOne({ firebaseUid });

    if (!currentUser) {
      throw new ApiError(404, "User not found.");
    }

    const chatUserId = new ObjectId(userToChatId);

    const chatUser = await users.findOne({ _id: chatUserId });

    if (!chatUser) {
      throw new ApiError(404, "Chat user not found.");
    }

    const allMessages = await messages
      .find({
        $or: [
          {
            senderId: currentUser._id,
            receiverId: chatUserId,
          },
          {
            senderId: chatUserId,
            receiverId: currentUser._id,
          },
        ],
      })
      .sort({ createdAt: 1, _id: 1 })
      .toArray();

    return json({
      success: true,
      message: "Messages retrieved successfully.",
      messages: allMessages,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
