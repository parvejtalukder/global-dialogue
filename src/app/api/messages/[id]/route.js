import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { getIO, describeDelivery } from "@/lib/server/socket";
import { deleteMessage, editMessage } from "@/lib/server/messages";
import { translateAndPatchMessage } from "@/lib/server/messageTranslation";
import { requestTranslation } from "@/lib/queue/executor";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// NOTE on the `[id]` segment: GET reads it as the chat PARTNER's user id (history
// with that person), DELETE reads it as the MESSAGE id being deleted and PATCH as the
// MESSAGE id being edited. All are ObjectIds, so the verb - not the id - decides how
// the segment is interpreted; each handler validates the one it expects.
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
// PATCH /api/messages/[id]  ([id] = the TEXT message to edit)
//
// Editing is TEXT ONLY and SENDER ONLY (enforced in the service). The edit rewrites the
// original words, resets the translation for the new words, and fans `messageEdited` out
// to BOTH participants' personal rooms so the other side re-renders the same bubble with
// the same text (and, once the provider answers, the same translation). Delivery state is
// reported rather than assumed, like every other write path.
export async function PATCH(request, { params }) {
  try {
    const { id: messageId } = await params;
    const body = await request.json().catch(() => ({}));
    const { uid: firebaseUid } = await verifyFirebaseToken(request);

    const db = await getDB();
    const currentUser = await db.collection("users").findOne({ firebaseUid });
    if (!currentUser) throw new ApiError(404, "User not found.");

    const result = await editMessage({
      db,
      messageId,
      userId: currentUser._id,
      originalText: body.text,
      emit: async (message) => {
        // Participant-only delivery, identical to the send/delete paths. Unlike the
        // deleted echo, this payload carries the EDITED content on purpose.
        const emitResult = await getIO()
          ?.to([`user:${message.receiverId}`, `user:${message.senderId}`])
          .emit("messageEdited", message);
        return describeDelivery(emitResult);
      },
    });

    // Re-translate the NEW words. Queue mode persists a durable intent (never calling the
    // provider inline); with the queue off the direct path runs inline as before. The
    // intent's identity comes from the outbox marker written WITH the edit, so this call
    // and the reconciler cannot create two different jobs for one edit.
    const { message } = result;
    if (result.needsTranslation && message.receiverId) {
      const intent = {
        kind: "RETRY",
        messageId: new ObjectId(String(messageId)),
        forState: "text",
        revision: result.translationIntent?.revision ?? null,
        claim: result.translationIntent?.claim ?? null,
      };
      void requestTranslation(intent, {
        direct: () =>
          translateAndPatchMessage({
            messageId: intent.messageId,
            text: message.textMessage?.originalText,
            senderId: message.senderId,
            receiverId: message.receiverId,
            senderLanguage: message.textMessage?.senderLanguage,
            receiverLanguage: message.textMessage?.receiverLanguage,
          }),
      }).catch((error) => {
        console.error("Edit translation scheduling failed:", error?.message);
      });
    }

    return json({
      success: true,
      message: "Message updated successfully.",
      data: message,
      delivery: result.delivery,
    });
  } catch (error) {
    return handleApiError(error);
  }
}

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
