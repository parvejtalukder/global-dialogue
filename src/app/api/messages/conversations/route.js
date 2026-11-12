import { verifyFirebaseToken } from "@/lib/server/auth";
import { getDB } from "@/lib/server/db";
import { ApiError, handleApiError, json } from "@/lib/server/http";
import { DELETED_MESSAGE_PLACEHOLDER } from "@/lib/shared/messages";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  try {
    const { uid: firebaseUid } = await verifyFirebaseToken(request);
    const db = await getDB();
    const users = db.collection("users");
    const messages = db.collection("messages");

    const currentUser = await users.findOne({ firebaseUid });

    if (!currentUser) {
      throw new ApiError(404, "User not found.");
    }

    const conversations = await messages
      .aggregate([
        {
          $match: {
            $or: [
              { senderId: currentUser._id },
              { receiverId: currentUser._id },
            ],
          },
        },
        {
          $addFields: {
            otherUserId: {
              $cond: [
                { $eq: ["$senderId", currentUser._id] },
                "$receiverId",
                "$senderId",
              ],
            },
            // A SOFT-DELETED message holds no content at all (the server $unset every
            // content field), so the sidebar must show the placeholder instead of
            // falling through to an empty/"Start a conversation" preview.
            lastMessageIsDeleted: {
              $eq: [{ $ifNull: ["$isDeleted", false] }, true],
            },
            // Voice-originated messages (`kind: "live"`, `inputType: "voice"`) carry their
            // text in transcript/translation, NOT in textMessage. Without these fallbacks a
            // voice message produced an EMPTY conversation preview (the sidebar showed
            // "Start a conversation" for a conversation that had just received one).
            lastMessage: {
              $cond: [
                { $eq: [{ $ifNull: ["$isDeleted", false] }, true] },
                DELETED_MESSAGE_PLACEHOLDER,
                {
                  $cond: [
                    { $eq: ["$senderId", currentUser._id] },
                    {
                      // The sender reads back their own words (the original transcript).
                      $ifNull: ["$textMessage.originalText", "$transcript.originalText"],
                    },
                    {
                      // The receiver sees the translation of the receiver's language, or - while
                      // the translation is still pending - the source transcript, exactly like a
                      // typed message whose translation has not landed yet.
                      $ifNull: [
                        "$textMessage.translatedText",
                        {
                          $ifNull: [
                            "$textMessage.originalText",
                            {
                              $ifNull: [
                                "$translation.translatedText",
                                "$transcript.originalText",
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          $sort: {
            createdAt: -1,
            _id: -1,
          },
        },
        {
          $group: {
            _id: "$otherUserId",
            lastMessageAt: { $first: "$createdAt" },
            lastMessageId: { $first: "$_id" },
            lastMessage: { $first: "$lastMessage" },
            lastMessageSenderId: { $first: "$senderId" },
            lastMessageIsImage: {
              $first: {
                $and: [
                  { $eq: [{ $ifNull: ["$textMessage", null] }, null] },
                  { $ne: [{ $ifNull: ["$imageMessage", null] }, null] },
                ],
              },
            },
            lastMessageIsDeleted: { $first: "$lastMessageIsDeleted" },
            // Voice-originated: the record is a live voice session (`kind: "live"`), which is
            // what the client uses to label the preview with the microphone indicator.
            lastMessageIsVoice: {
              $first: { $eq: [{ $ifNull: ["$kind", null] }, "live"] },
            },
          },
        },
        {
          $lookup: {
            from: "users",
            localField: "_id",
            foreignField: "_id",
            as: "user",
          },
        },
        {
          $unwind: "$user",
        },
        {
          $project: {
            _id: "$user._id",
            displayName: "$user.displayName",
            photoURL: "$user.photoURL",
            lastMessageAt: 1,
            lastMessageId: 1,
            lastMessage: {
              $cond: [
                "$lastMessageIsImage",
                "[Image]",
                "$lastMessage",
              ],
            },
            lastMessageIsImage: 1,
            // A deleted preview is neither an image nor a voice note: the sidebar must not
            // decorate the placeholder with the "[Image]"/microphone indicators.
            lastMessageIsVoice: {
              $cond: ["$lastMessageIsDeleted", false, "$lastMessageIsVoice"],
            },
            lastMessageIsDeleted: 1,
            lastMessageSenderId: 1,
          },
        },
        {
          $sort: {
            lastMessageAt: -1,
            lastMessageId: -1,
          },
        },
      ])
      .toArray();

    return json({
      success: true,
      message: "Conversations retrieved successfully.",
      conversations,
    });
  } catch (error) {
    return handleApiError(error);
  }
}
