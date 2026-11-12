import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { getIO, describeDelivery } from "@/lib/server/socket";
import { deleteMessage } from "@/lib/server/messages";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// NOTE on the `[id]` segment: GET reads it as the chat PARTNER's user id (history
// with that person), DELETE reads it as the MESSAGE id being deleted. Both are
// ObjectIds, so the verb - not the id - decides how the segment is interpreted;
// each handler validates the one it expects.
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

    // Soft-deleted messages ARE returned (flagged `isDeleted`) so both participants
    // keep the same timeline and render the deleted placeholder in place.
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

// DELETE /api/messages/[id]  ([id] = the MESSAGE to soft-delete)
//
// Ownership is enforced in the service: only the ORIGINAL SENDER may delete. The
// document is flagged and its content cleared, then `message_deleted` is fanned out
// to BOTH participants' personal rooms so every open client (including the other
// person's) swaps that bubble for the deleted placeholder in real time. The
// delivery state is reported rather than assumed, like every other write path.
export async function DELETE(request, { params }) {
  try {
    const { id: messageId } = await params;
    const { uid: firebaseUid } = await verifyFirebaseToken(request);

    const db = await getDB();
    const currentUser = await db.collection("users").findOne({ firebaseUid });
    if (!currentUser) throw new ApiError(404, "User not found.");

    const result = await deleteMessage({
      db,
      messageId,
      userId: currentUser._id,
      emit: async (message) => {
        // Participant-only delivery, identical to the send path. The payload is the
        // PUBLIC deleted shape: identity + flag, never any content.
        const emitResult = await getIO()
          ?.to([`user:${message.receiverId}`, `user:${message.senderId}`])
          .emit("message_deleted", message);
        return describeDelivery(emitResult);
      },
    });

    return json({
      success: true,
      message: result.alreadyDeleted
        ? "Message was already deleted."
        : "Message deleted successfully.",
      data: result.message,
      // null when nothing changed (idempotent re-delete), otherwise the real state.
      delivery: result.delivery,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
