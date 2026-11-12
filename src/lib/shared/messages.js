// Shared message contract (client AND server). One definition of the deleted
// placeholder, so the bubble, the conversation-list preview and any API response can
// never disagree about what a deleted message looks like.
export const DELETED_MESSAGE_PLACEHOLDER = "This message was deleted";

// Single predicate for the deleted flag: tolerant of the thin payloads the realtime
// events carry (identity + flag only) and of a full history/echo document.
export const isDeletedMessage = (message) => message?.isDeleted === true;
