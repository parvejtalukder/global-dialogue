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
            lastMessage: {
              $cond: [
                { $eq: ["$senderId", currentUser._id] },
                {
                  $ifNull: ["$textMessage.originalText", null],
                },
                {
                  $ifNull: [
                    "$textMessage.translatedText",
                    "$textMessage.originalText",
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
