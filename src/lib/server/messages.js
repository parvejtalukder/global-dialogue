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
import { MAX_MESSAGE_LENGTH } from "./request-limit.js";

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

// ---- TEXT EDIT ------------------------------------------------------------------
// An edit only ever rewrites the ORIGINAL words of a TEXT message, so the receiver's
// copy keeps its translation contract and `textMessage` stays the single source of
// content. Anything with no editable text (an image, a live/voice session) and anything
// already deleted is refused: an edit can neither resurrect nor repurpose a message.

// ONLY the original sender may edit - exactly like delete: the receiver can never
// rewrite what the sender said. Compared as strings so ObjectId/string storage both work.
export const canEditMessage = (doc, userId) =>
  Boolean(doc) &&
  Boolean(userId) &&
  String(doc.senderId ?? "") === String(userId);

// Editable = a non-deleted, non-live document that actually carries original text.
export const isEditableMessage = (doc) =>
  Boolean(doc) &&
  doc.isDeleted !== true &&
  doc.kind !== "live" &&
  Boolean(doc.textMessage) &&
  typeof doc.textMessage.originalText === "string";

// The ONLY mutation an edit performs: replace the original text and reset the
// translation slots, because the previous translation describes the PREVIOUS words.
// A same-language pair needs no provider round-trip and is marked done immediately.
export const buildEditUpdate = ({
  originalText,
  senderLanguage = null,
  receiverLanguage = null,
  now = () => new Date(),
}) => {
  const ts = now();
  const sameLanguage =
    String(senderLanguage || "").trim().toLowerCase() ===
    String(receiverLanguage || "").trim().toLowerCase();
  const set = {
    "textMessage.originalText": originalText,
    "textMessage.senderLanguage": senderLanguage ?? null,
    "textMessage.receiverLanguage": receiverLanguage ?? null,
    "textMessage.translatedText": sameLanguage ? originalText : null,
    "textMessage.translationStatus": sameLanguage ? "done" : "pending",
    editedAt: ts,
    updatedAt: ts,
  };
  if (!sameLanguage) {
    // Atomic outbox marker, written WITH the edit, so a crash before the durable
    // intent exists is recovered by queue/reconcile.js. Timestamp-derived identity
    // makes the intent's dedupe key unique PER EDIT (the send path's key is per
    // message, so reusing it would make the second translation a no-op).
    set.translationQueue = {
      state: "pending",
      kind: "RETRY",
      forState: "text",
      revision: ts.getTime(),
      claim: `edit-${ts.getTime()}`,
      updatedAt: ts,
    };
  }
  return {
    $set: set,
    // A stale failure reason from the previous words must not outlive the edit.
    $unset: { "textMessage.translationErrorCode": "" },
  };
};

// The public shape shared by the PATCH response and the `messageEdited` fan-out. It
// carries the EDITED content (both sides must re-render the bubble), unlike the deleted
// shape which carries identity only.
export const publicEditedMessage = (doc) => ({
  _id: String(doc._id),
  senderId: doc.senderId != null ? String(doc.senderId) : null,
  receiverId: doc.receiverId != null ? String(doc.receiverId) : null,
  kind: doc.kind ?? null,
  textMessage: doc.textMessage ?? null,
  imageMessage: doc.imageMessage ?? null,
  isDeleted: doc.isDeleted === true,
  editedAt: doc.editedAt ?? null,
  createdAt: doc.createdAt ?? null,
  updatedAt: doc.updatedAt ?? null,
});

export async function editMessage({
  db,
  messageId,
  userId,
  originalText,
  now = () => new Date(),
  emit = null,
}) {
  if (!userId) throw new ApiError(401, "Authentication required.");
  if (!isValidMessageId(messageId)) {
    throw new ApiError(400, "Invalid message ID.");
  }

  const text = String(originalText ?? "").trim();
  if (!text) throw new ApiError(400, "Message text is required.");
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new ApiError(413, "Message is too long.");
  }

  const messages = db.collection("messages");
  const _id = new ObjectId(String(messageId));

  const doc = await messages.findOne({ _id });
  // Not-found and not-yours stay DIFFERENT answers: the caller is a participant of the
  // conversation, so "exists but not yours" is a real signal (mirrors deleteMessage).
  if (!doc) throw new ApiError(404, "Message not found.");
  if (!canEditMessage(doc, userId)) {
    throw new ApiError(403, "You can only edit your own messages.");
  }
  if (doc.isDeleted === true) {
    throw new ApiError(409, "A deleted message cannot be edited.");
  }
  if (!isEditableMessage(doc)) {
    throw new ApiError(400, "Only text messages can be edited.");
  }

  const updated = await messages.findOneAndUpdate(
    // `isDeleted` guard: a concurrent delete always wins - an edit must never write
    // text back into a document whose content the server already cleared.
    { _id, senderId: doc.senderId, isDeleted: { $ne: true } },
    buildEditUpdate({
      originalText: text,
      senderLanguage: doc.textMessage?.senderLanguage ?? null,
      receiverLanguage: doc.textMessage?.receiverLanguage ?? null,
      now,
    }),
    { returnDocument: "after" }
  );

  if (!updated) {
    const current = await messages.findOne({ _id });
    if (current?.isDeleted === true) {
      throw new ApiError(409, "A deleted message cannot be edited.");
    }
    throw new ApiError(404, "Message not found.");
  }

  const publicMessage = publicEditedMessage(updated);

  let delivery = null;
  if (typeof emit === "function") {
    // Best-effort realtime fan-out; persistence is the durable source of truth (the
    // edit is just another `updatedAt` change, so catch-up replays it).
    try {
      delivery = (await emit(publicMessage)) ?? null;
    } catch {
      delivery = null;
    }
  }

  return {
    message: publicMessage,
    participants: participantIds(updated),
    // The route re-runs the translation pipeline when this is true.
    needsTranslation: updated.textMessage?.translationStatus === "pending",
    // Identity of the durable outbox marker written with this edit, so the route's
    // intent carries the SAME dedupe key the reconciler would recreate.
    translationIntent: updated.translationQueue
      ? {
          revision: updated.translationQueue.revision ?? null,
          claim: updated.translationQueue.claim ?? null,
        }
      : null,
    delivery,
  };
}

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
