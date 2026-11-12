// DM message lifecycle services: SOFT DELETE.
//
// A message row is NEVER removed. Deleting only flags the document and CLEARS the
// fields that carry user content, which is what makes the delete real:
//   - the timeline stays stable for BOTH participants (no shifting ids/order),
//   - bounded catch-up (`/api/messages/updates`) and the conversation list keep
//     working off `updatedAt` exactly as they do for any other update,
//   - the text is unreadable afterwards - it is not merely hidden by the UI - and
//     every writer that could repopulate it refuses a deleted document (see the
//     `isDeleted` guards in live.js / translation-apply.js).
//
// Dependencies are injected (db/now/emit) so the service is unit-testable without
// MongoDB or Socket.IO, exactly like `message-image.js` and `live.js`.
import { ObjectId } from "mongodb";
import { ApiError } from "./http.js";

// Client-facing placeholder for a deleted message lives in
// `src/lib/shared/messages.js` (the UI and the conversation list both render it).
// This module deliberately returns NO content, only identity + flags.

// Content-bearing fields cleared by a soft delete. `textMessage` and `transcript`
// are the two the product specifies; the live/progressive slots and the image are
// cleared for the same reason - a deleted message must not leak text OR media
// through any render path (bubble, preview, live delta).
export const SOFT_DELETED_FIELDS = [
  "textMessage",
  "transcript",
  "translation",
  "preview",
  "segments",
  "imageMessage",
];

export const isValidMessageId = (value) =>
  Boolean(value) && ObjectId.isValid(String(value));

// The ONLY mutation a soft delete performs: flag it, stamp it, clear the content.
export const buildSoftDeleteUpdate = ({ now = () => new Date() } = {}) => {
  const ts = now();
  return {
    $set: { isDeleted: true, deletedAt: ts, updatedAt: ts },
    $unset: Object.fromEntries(SOFT_DELETED_FIELDS.map((field) => [field, ""])),
  };
};

// ONLY the original sender may delete a message: the receiver can never rewrite
// what the sender said. Compared as strings so ObjectId/string storage both work.
export const canDeleteMessage = (doc, userId) =>
  Boolean(doc) &&
  Boolean(userId) &&
  String(doc.senderId ?? "") === String(userId);

// The public shape of a deleted message: identity + flag only, NEVER content.
export const publicDeletedMessage = (doc) => ({
  _id: String(doc._id),
  senderId: doc.senderId != null ? String(doc.senderId) : null,
  receiverId: doc.receiverId != null ? String(doc.receiverId) : null,
  kind: doc.kind ?? null,
  isDeleted: true,
  deletedAt: doc.deletedAt ?? null,
  updatedAt: doc.updatedAt ?? null,
});

// Both participants, sender LAST so a self-conversation would still emit once.
export const participantIds = (doc) =>
  [doc.receiverId, doc.senderId]
    .filter((id) => id != null)
    .map((id) => String(id));

export async function deleteMessage({
  db,
  messageId,
  userId,
  now = () => new Date(),
  emit = null,
}) {
  if (!userId) throw new ApiError(401, "Authentication required.");
  if (!isValidMessageId(messageId)) {
    throw new ApiError(400, "Invalid message ID.");
  }

  const messages = db.collection("messages");
  const _id = new ObjectId(String(messageId));

  const doc = await messages.findOne({ _id });
  // Not-found and not-yours are DIFFERENT answers on purpose: the caller is a
  // participant of the conversation, so "exists but not yours" is a real signal
  // and must not be disguised as a 404.
  if (!doc) throw new ApiError(404, "Message not found.");
  if (!canDeleteMessage(doc, userId)) {
    throw new ApiError(403, "You can only delete your own messages.");
  }

  // Idempotent: deleting twice changes nothing and must NOT fan out a second
  // event (a duplicate `message_deleted` would be harmless for clients, but it
  // would also report a delivery that never happened).
  if (doc.isDeleted === true) {
    return {
      message: publicDeletedMessage(doc),
      participants: participantIds(doc),
      deleted: false,
      alreadyDeleted: true,
      delivery: null,
    };
  }

  const ts = now();
  // Filter on the STORED senderId (works for ObjectId and string storage) plus
  // `isDeleted` so two concurrent deletes cannot double-apply or double-emit.
  const updated = await messages.findOneAndUpdate(
    { _id, senderId: doc.senderId, isDeleted: { $ne: true } },
    buildSoftDeleteUpdate({ now: () => ts }),
    { returnDocument: "after" }
  );

  if (!updated) {
    // Lost the race: it was already deleted between the read and the write.
    const current = await messages.findOne({ _id });
    return {
      message: publicDeletedMessage(current ?? { ...doc, isDeleted: true, deletedAt: ts }),
      participants: participantIds(doc),
      deleted: false,
      alreadyDeleted: true,
      delivery: null,
    };
  }

  const publicMessage = publicDeletedMessage(updated);

  let delivery = null;
  if (typeof emit === "function") {
    // Best-effort realtime fan-out. PERSISTENCE is the durable source of truth:
    // catch-up replays the deletion (it is just another `updatedAt` change), so a
    // missed event is recovered on the next connect.
    try {
      delivery = (await emit(publicMessage)) ?? null;
    } catch {
      delivery = null;
    }
  }

  return {
    message: publicMessage,
    participants: participantIds(updated),
    deleted: true,
    alreadyDeleted: false,
    delivery,
  };
}
