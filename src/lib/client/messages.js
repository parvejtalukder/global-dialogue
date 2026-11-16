// Client-safe message helpers (no server imports). Shared by the chat hook and
// render components so history/socket de-duplication stays consistent.

export const uniqueMessages = (previous, incoming) => {
  const incomingId = String(incoming?._id ?? "");
  if (!incomingId) return previous;
  const alreadyExists = previous.some(
    (message) => String(message._id) === incomingId
  );
  if (alreadyExists) return previous;
  return [...previous, incoming];
};

export const mergeMessages = (history, liveMessages) => {
  const map = new Map();
  for (const message of [...history, ...liveMessages]) {
    const id = String(message?._id ?? "");
    if (!id) continue;
    const existing = map.get(id);
    // A delete is TERMINAL: a flagged copy always wins over an unflagged one, whichever
    // side of the merge it came from. Without this, a stale local/history copy could be
    // merged back over the flagged row and resurrect content the server already cleared.
    if (existing?.isDeleted === true && message.isDeleted !== true) continue;
    map.set(id, message);
  }
  return Array.from(map.values()).sort(
    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
  );
};

// ---- SOFT DELETE -------------------------------------------------------------
// Apply a `message_deleted` payload to the local list. The echo is deliberately
// THIN (identity + flag), so the content slots are emptied here too: a deleted
// message must be empty in memory exactly as it is in the database, not merely
// hidden by a flag check in one component.
//
// Idempotent by construction: a replayed event (or the optimistic local apply
// followed by the socket echo) cannot double-apply, and an untouched list keeps its
// IDENTITY so React does not re-render the whole conversation for nothing.
export const applyMessageDeleted = (messages, payload) => {
  const id = String(payload?._id ?? payload?.messageId ?? "");
  if (!id) return messages;

  let changed = false;
  const next = messages.map((message) => {
    if (String(message?._id ?? "") !== id) return message;
    if (message.isDeleted === true) return message; // already deleted: no-op
    changed = true;
    return {
      ...message,
      isDeleted: true,
      deletedAt: payload.deletedAt ?? null,
      // Keep the client's catch-up cursor in step with the server's (`/messages/updates`
      // pages by `updatedAt`), so the same row is not re-fetched after every reconnect.
      updatedAt: payload.updatedAt ?? message.updatedAt ?? null,
      // Mirrors the server's soft delete: content (and the live/progressive slots)
      // are cleared, so no render path can still show the deleted words.
      textMessage: null,
      transcript: null,
      translation: null,
      preview: null,
      segments: null,
      liveDelta: null,
      imageMessage: null,
    };
  });

  return changed ? next : messages;
};

// ---- TEXT EDIT ---------------------------------------------------------------
// Apply a `messageEdited` payload (or the PATCH response) to the local list. Only the
// SAME id is touched, and only its content slots: an edit changes the words, never the
// identity or the position, so the timeline cannot shift for either participant.
//
// A deleted message stays TERMINAL: an edit that crossed a delete on the wire must not
// put text back into a bubble the server already cleared (mirrors applyMessageDeleted).
// Untouched lists keep their IDENTITY so React does not re-render the whole conversation.
export const applyMessageEdited = (messages, payload) => {
  const id = String(payload?._id ?? payload?.messageId ?? "");
  if (!id) return messages;
  if (payload?.isDeleted === true) return messages;

  let changed = false;
  const next = messages.map((message) => {
    if (String(message?._id ?? "") !== id) return message;
    if (message.isDeleted === true) return message; // deleted is final

    changed = true;
    return {
      ...message,
      // Merge the content slots so a thin payload cannot drop fields the bubble needs
      // (an edited message keeps whatever the server did not resend).
      textMessage: payload.textMessage
        ? { ...message.textMessage, ...payload.textMessage }
        : message.textMessage,
      editedAt: payload.editedAt ?? message.editedAt ?? null,
      // Keep the catch-up cursor in step with the server (`/messages/updates` pages by
      // `updatedAt`), so the same edit is not re-fetched after every reconnect.
      updatedAt: payload.updatedAt ?? message.updatedAt ?? null,
    };
  });

  return changed ? next : messages;
};

// Resolve image sources from either a legacy string or the stored object.
export const resolveImageSources = (message) => {
  const raw = message?.imageMessage;
  if (!raw) return null;
  if (typeof raw === "string") return { thumbnailUrl: raw, url: raw };
  const url = raw.url || raw.secure_url || null;
  if (!url) return null;
  return { thumbnailUrl: raw.thumbnailUrl || url, url };
};
