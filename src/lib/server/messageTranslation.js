// Background translation of an ordinary TEXT message, applied to the STORED document.
//
// Extracted from the send route so the EDIT path re-runs the EXACT same pipeline (same
// provider call, same `pending` guard, same realtime events) instead of growing a second,
// subtly different implementation. Every write is guarded by `translationStatus: "pending"`
// AND `isDeleted: { $ne: true }`, so a duplicate/late result - or a delete that lands while
// the provider is thinking - can never overwrite state that has already moved on.
import { getDB } from "./db.js";
import { getIO } from "./socket.js";
import { startTrace } from "./trace.js";
import { translateText } from "./translate.js";

export const translateAndPatchMessage = async ({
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
