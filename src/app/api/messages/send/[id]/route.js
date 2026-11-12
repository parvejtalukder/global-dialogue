import { ObjectId } from "mongodb";
import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { getIO, describeDelivery } from "@/lib/server/socket";
import { startTrace } from "@/lib/server/trace";
import { translateText } from "@/lib/server/translate";
import { requestTranslation } from "@/lib/queue/executor";
import {
  checkRequestLimit,
  MAX_MESSAGE_LENGTH,
} from "@/lib/server/request-limit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const translateAndPatchMessage = async ({
  messageId,
  text,
  senderId,
  receiverLanguage,
  receiverId,
  senderLanguage,
  traceId,
}) => {
  const t = startTrace("msg.translate", traceId);
  try {
    t.mark("provider_start");
    const translatedText = await translateText(
      text,
      senderLanguage,
      receiverLanguage
    );
    t.mark("provider_done");

    const messages = (await getDB()).collection("messages");

    const result = await messages.updateOne(
      {
        _id: messageId,
        // A soft-deleted message is never written to again (see translation-apply.js).
        isDeleted: { $ne: true },
        "textMessage.translationStatus": "pending",
      },
      {
        $set: {
          "textMessage.translatedText": translatedText,
          "textMessage.translationStatus": "done",
          updatedAt: new Date(),
        },
      }
    );

    t.mark("db_update");

    if (result.matchedCount === 0) {
      t.end();
      return;
    }

    getIO()
      ?.to([`user:${receiverId}`, `user:${senderId}`])
      .emit("messageTranslated", {
        _id: messageId.toString(),
        translatedText,
      });
    t.mark("emit_translated");
    t.end();
  } catch (error) {
    console.error("Background translation failed:", error.message);

    try {
      const messages = (await getDB()).collection("messages");

      const result = await messages.updateOne(
        {
          _id: messageId,
          // Same hard stop as the success path: never resurrect cleared text.
          isDeleted: { $ne: true },
          "textMessage.translationStatus": "pending",
        },
        {
          $set: {
            "textMessage.translationStatus": "failed",
            updatedAt: new Date(),
          },
        }
      );

      if (result.matchedCount === 0) return;

      getIO()
        ?.to([`user:${receiverId}`, `user:${senderId}`])
        .emit("messageTranslationFailed", {
          _id: messageId.toString(),
        });
    } catch (innerError) {
      console.error(
        "Failed to update translation status",
        innerError.message
      );
    }
  }
};

export async function POST(request, { params }) {
  const t = startTrace("msg.send");
  try {
    const { id: receiverId } = await params;
    const body = await request.json().catch(() => ({}));
    const { text, image } = body;

    if (!receiverId || !ObjectId.isValid(receiverId)) {
      throw new ApiError(400, "Invalid receiver ID.");
    }

    const { uid: firebaseUid } = await verifyFirebaseToken(request);
    t.mark("auth");
    const db = await getDB();
    t.mark("db_connect");
    const users = db.collection("users");
    const messages = db.collection("messages");

    const currentUser = await users.findOne({ firebaseUid });
    t.mark("db_sender");

    if (!currentUser) {
      throw new ApiError(404, "User not found.");
    }

    const receiverUser = await users.findOne({
      _id: new ObjectId(receiverId),
    });
    t.mark("db_receiver");

    if (!receiverUser) {
      throw new ApiError(404, "Receiver not found.");
    }

    if (currentUser._id.equals(receiverUser._id)) {
      throw new ApiError(400, "You cannot send a message to yourself.");
    }

    const senderId = currentUser._id;
    const receiverIdObject = receiverUser._id;

    const limit = checkRequestLimit({ userId: senderId });
    if (!limit.allowed) {
      throw new ApiError(429, "Too many requests. Please slow down.");
    }

    let textMessage = null;
    let imageMessage = null;

    if (typeof text === "string" && text.trim()) {
      const senderLanguage = currentUser.language || "en";
      const receiverLanguage = receiverUser.language || "en";

      const originalText = text.trim();

      if (originalText.length > MAX_MESSAGE_LENGTH) {
        throw new ApiError(413, "Message is too long.");
      }

      const sameLanguage =
        senderLanguage.toLowerCase() ===
        receiverLanguage.toLowerCase();

      textMessage = {
        originalText,
        translatedText: sameLanguage ? originalText : null,
        senderLanguage,
        receiverLanguage,
        translationStatus: sameLanguage ? "done" : "pending",
      };
    } else if (image) {
      imageMessage = image;
    } else {
      throw new ApiError(400, "Text or image is required.");
    }

    const newMessage = {
      senderId,
      receiverId: receiverIdObject,
      textMessage,
      imageMessage,
      // Atomic outbox marker: written WITH the message, so a crash before the
      // separate durable intent is created is recovered by queue/reconcile.js.
      ...(textMessage?.translationStatus === "pending"
        ? {
            translationQueue: {
              state: "pending",
              kind: "TEXT",
              updatedAt: new Date(),
            },
          }
        : {}),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const result = await messages.insertOne(newMessage);
    t.mark("db_insert");

    const savedMessage = {
      ...newMessage,
      _id: result.insertedId.toString(),
      senderId: String(newMessage.senderId),
      receiverId: String(newMessage.receiverId),
    };

    const emitResult = await getIO()
      ?.to([
        `user:${savedMessage.receiverId}`,
        `user:${savedMessage.senderId}`,
      ])
      .emit("newMessage", savedMessage);
    // Report the ACTUAL delivery state instead of assuming success. The emit is
    // AWAITED: the bus facade resolves publisher readiness before publishing.
    const delivery = describeDelivery(emitResult);
    t.mark("emit_new");

    if (textMessage?.translationStatus === "pending") {
      void requestTranslation(
        {
          kind: "TEXT",
          messageId: result.insertedId,
          forState: "text",
        },
        {
          // Direct path (queue disabled): unchanged current behavior.
          direct: () =>
            translateAndPatchMessage({
              messageId: result.insertedId,
              text: textMessage.originalText,
              senderLanguage: textMessage.senderLanguage,
              receiverLanguage: textMessage.receiverLanguage,
              senderId: savedMessage.senderId,
              receiverId: savedMessage.receiverId,
              traceId: t.id,
            }),
        }
      );
    }

    t.mark("response");
    t.end();

    return json(
      {
        success: true,
        message: "Message sent successfully.",
        data: {
          _id: result.insertedId,
          ...newMessage,
        },
        // Accurate realtime delivery state for THIS send — never assumed.
        delivery,
      },
      201
    );
  } catch (error) {
    t.end();
    return handleApiError(error);
  }
}
