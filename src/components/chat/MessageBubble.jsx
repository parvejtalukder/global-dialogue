"use client";

import { useState } from "react";
import { Ban, CheckCheck, LoaderCircle, Mic, Pencil, Trash2, X } from "lucide-react";
import { formatTime } from "@/utils/chatHelpers";
import { DELETED_MESSAGE_PLACEHOLDER, isDeletedMessage } from "@/lib/shared/messages";
import MessageImage from "@/components/chat/MessageImage";
import { resolveImageSources } from "@/lib/client/messages";
import {
  liveLabel,
  liveDeltaIsNewest,
  readableLiveText,
  hasReadableTranslation,
  isTranslationFailed,
  isTranslationStale,
  isInterimOnlyCancellation,
  isPreviewUnconfirmed,
  isProvisionalTranslation,
  previewText,
} from "@/lib/client/liveReducer";

const MessageBubble = ({
  message,
  currentUserId,
  // Sender-only affordance: the bubble never decides WHO may delete, it only offers the
  // control when the parent provided a handler. `deleting` marks the in-flight request.
  onRequestDelete = null,
  deleting = false,
  // Sender-only TEXT edit. The bubble owns the draft (the parent owns the request) so a
  // failed save keeps the user's words on screen; `savingEdit` marks the in-flight PATCH.
  onSaveEdit = null,
  savingEdit = false,
}) => {
  const senderId = String(
    message.senderId?._id ?? message.senderId ?? ""
  );

  const isMine =
    Boolean(currentUserId) &&
    senderId === currentUserId;

    // One source for the bubble chrome and its meta colour, so the deleted placeholder
    // and the normal bubble can never drift apart.
    const bubbleTone = isMine
      ? "rounded-br-md bg-amber-500 text-white"
      : "rounded-bl-md border border-slate-200 bg-white text-slate-800";
    const metaTone = isMine ? "text-blue-100" : "text-slate-400";

    // Inline editor state, declared BEFORE the deleted early-return so this component's
    // hook order is identical on every render (a delete elsewhere must never change it).
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState("");
    const [editError, setEditError] = useState("");

    // Editable = the parent offered the action AND this is a non-deleted TEXT message with
    // original words: an image, and a live/voice session, are never editable.
    const originalText =
      typeof message.textMessage?.originalText === "string"
        ? message.textMessage.originalText
        : "";
    const canEdit =
      Boolean(onSaveEdit) &&
      isMine &&
      Boolean(originalText) &&
      !isDeletedMessage(message) &&
      message.kind !== "live";

    const startEdit = () => {
      setDraft(originalText);
      setEditError("");
      setEditing(true);
    };

    const cancelEdit = () => {
      setEditing(false);
      setEditError("");
    };

    const saveEdit = async () => {
      const next = draft.trim();
      if (!next) {
        setEditError("Message text is required.");
        return;
      }
      // An unchanged draft is a no-op, not a request.
      if (next === originalText.trim()) {
        setEditing(false);
        setEditError("");
        return;
      }
      try {
        await onSaveEdit(message, next);
        setEditing(false);
        setEditError("");
      } catch (err) {
        // Keep the draft so a retry never loses the user's words; the page-level error
        // banner already explains the failure.
        setEditError(err?.message || "Could not edit the message.");
      }
    };

    // A soft-deleted message is TERMINAL. This early return is deliberate: no live,
    // translation or image path below may run for it, so a stale/echoed payload cannot
    // put content back into a bubble whose content the server already cleared. Only the
    // side (mine/theirs) and the timestamp survive.
    if (isDeletedMessage(message)) {
      return (
        <div className={`flex ${isMine ? "justify-end" : "justify-start"}`}>
          <div
            className={`max-w-[88%] rounded-2xl px-4 py-3 shadow-sm sm:max-w-[75%] ${bubbleTone}`}
          >
            <div className="flex items-center gap-2">
              <Ban className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <p className="text-sm italic opacity-80">
                {DELETED_MESSAGE_PLACEHOLDER}
              </p>
            </div>

            <div
              className={`mt-1.5 flex items-center justify-end text-[10px] ${metaTone}`}
            >
              <span>{formatTime(message.createdAt)}</span>
            </div>
          </div>
        </div>
      );
    }

    const translationStatus = 
      message.textMessage?.translationStatus;
    const isTranslating =
      !isMine && translationStatus === "pending";
    const translationFailed =
      !isMine && translationStatus === "failed";

    const isLive = message.kind === "live";
    const liveStateLabel = isLive ? liveLabel(message.liveState) : "";

    const liveText = isLive
      ? isMine
        ? (message.transcript && message.transcript.originalText) || ""
        : readableLiveText(message)
      : "";
    // Streamed partial output is explicitly "may change" while it is what the receiver is
    // reading (a NEWER delta than the last committed translation).
    const showingPartial = isLive && !isMine && liveDeltaIsNewest(message);

    const text = isLive
      ? liveText
      : message.textMessage
      ? isMine
        ? message.textMessage.originalText ||
          message.textMessage.translatedText
        : message.textMessage.translatedText ||
          message.textMessage.originalText
      : "";

    // PROVISIONAL preview: the uncommitted tail, translated while the sender is still
    // speaking. It is displayed SEPARATELY from the committed translation and always
    // labelled as changeable — never presented as confirmed recognition.
    const preview = isLive && !isMine ? previewText(message) : "";
    const previewUnconfirmed = isLive && isPreviewUnconfirmed(message);
    const showPreview =
      Boolean(preview) && (message.liveState === "live" || previewUnconfirmed);

    // Meaningful placeholder so a live bubble is never an empty timestamp only.
    let placeholder = "";
    if (isLive && !liveText && !showPreview) {
      if (message.liveState === "finalizing") placeholder = "Finalizing…";
      else if (message.liveState === "failed") placeholder = "Translation failed";
      else if (message.liveState === "interrupted") placeholder = "Interrupted";
      // TERMINAL states must NEVER claim the mic is listening.
      else if (message.liveState === "cancelled") placeholder = "No speech detected";
      else if (message.liveState === "final") placeholder = "";
      else if (
        !isMine &&
        message.translation &&
        message.translation.status === "pending"
      )
        placeholder = "Translating…";
      else placeholder = "Listening…";
    }

    // Receiver labeling: distinguish "no translation" from "latest failed".
    let liveNote = "";
    if (isLive && !isMine && !showPreview) {
      if (!hasReadableTranslation(message)) {
        liveNote = "Original text — translation unavailable.";
      } else if (isTranslationFailed(message) || isTranslationStale(message)) {
        liveNote =
          "Latest update couldn't be translated — showing earlier translation.";
      }
    }

  const hasImage = Boolean(resolveImageSources(message));

  return (
    <div
      className={`flex ${
        isMine ? "justify-end" : "justify-start"
      }`}>
      <div
        className={`max-w-[88%] rounded-2xl px-4 py-3 shadow-sm sm:max-w-[75%] ${bubbleTone}`}>
        {hasImage && <MessageImage message={message} />}

        {editing ? (
          // Inline editor: a text-only, sender-only rewrite of the SAME bubble. It never
          // replaces the image slot above, so an image message simply cannot reach here.
          <div className="min-w-[14rem]">
            <textarea
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              rows={3}
              autoFocus
              aria-label="Edit message"
              className="w-full resize-y rounded-lg border border-white/40 bg-white/95 px-2 py-1.5 text-sm text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
            />
            {editError && (
              <p className="mt-1 text-[11px] font-medium" role="alert">
                {editError}
              </p>
            )}
            <div className="mt-1.5 flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={cancelEdit}
                disabled={savingEdit}
                aria-label="Cancel editing"
                className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold opacity-90 hover:opacity-100 disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" /> Cancel
              </button>
              <button
                type="button"
                onClick={saveEdit}
                disabled={savingEdit || !draft.trim()}
                className="flex items-center gap-1 rounded-lg bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-800 hover:bg-slate-100 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {savingEdit && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                Save
              </button>
            </div>
          </div>
        ) : (
          (text || placeholder) && (
            <p
              className={`whitespace-pre-wrap break-words text-sm leading-6 ${
                placeholder && !text ? "italic opacity-80" : ""
              }`}
            >
              {text || placeholder}
            </p>
          )
        )}

        {liveText && showingPartial && (
          <p className="mt-1 text-[10px] italic opacity-80">Live — may change.</p>
        )}

        {isLive && !isMine && liveText && isInterimOnlyCancellation(message) && (
          <p className="mt-1 text-[10px] italic opacity-80">
            Unconfirmed — recognition was not stable.
          </p>
        )}

        {isLive &&
          !isMine &&
          liveText &&
          !isInterimOnlyCancellation(message) &&
          isProvisionalTranslation(message) && (
            <p className="mt-1 text-[10px] italic opacity-80">Live — may change.</p>
          )}

        {isLive &&
          !isMine &&
          liveText &&
          message.translation &&
          message.translation.status === "pending" && (
            <p className="mt-0.5 text-[10px] italic opacity-70">Updating…</p>
          )}

        {showPreview && (
          <div className="mt-1">
            <p className="whitespace-pre-wrap break-words text-sm leading-6 italic opacity-80">
              {preview}
            </p>
            <p className="mt-0.5 text-[10px] italic opacity-70">
              {previewUnconfirmed
                ? "Unconfirmed — recognition was not stable."
                : "Live — may change."}
            </p>
          </div>
        )}

        {liveNote && (
          <p className="mt-1 text-[10px] italic opacity-80">{liveNote}</p>
        )}
  
        {isTranslating && (
          <div className="mt-1 flex items-center gap-1.5 text-xs italic   opacity-70">
            <LoaderCircle className="h-3 w-3 animate-spin" />
            <span>Translating...</span>
          </div>
        )}
  
        {translationFailed && (
          <p className="mt-1 text-xs italic opacity-70">
            Translation unavailable
          </p>
        )}
  
        {isLive && liveStateLabel && (
          <div className="mt-1.5 flex items-center gap-1.5 text-[10px] font-medium">
            <Mic className="h-3 w-3" />
            <span>{liveStateLabel}</span>
            {message.liveState === "live" && (
              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-current" />
            )}
          </div>
        )}

        <div
          className={`mt-1.5 flex items-center justify-end gap-1 text-[10px] ${metaTone}`}
        >
          {/* Sender-only, and it disappears together with the content: a deleted message
              offers no control, and a receiver never gets one. Touch devices have no
              hover, so the affordance stays visible (subdued) instead of hover-revealed. */}
          {isMine && onRequestDelete && (
            <button
              type="button"
              onClick={() => onRequestDelete(message)}
              disabled={deleting}
              aria-label="Delete message"
              title="Delete message"
              className="rounded p-0.5 opacity-70 transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {deleting ? (
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {/* TEXT EDIT: sender-only, non-deleted, text messages only (enforced again on the
              server). Hidden while the bubble is already the editor - its own Cancel
              control is the way out. */}
          {canEdit && !editing && (
            <button
              type="button"
              onClick={startEdit}
              disabled={savingEdit}
              aria-label="Edit message"
              title="Edit message"
              className="rounded p-0.5 opacity-70 transition hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {savingEdit ? (
                <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Pencil className="h-3.5 w-3.5" />
              )}
            </button>
          )}

          {message.editedAt ? <span className="italic opacity-80">edited</span> : null}

          <span>{formatTime(message.createdAt)}</span>
  
          {isMine && (
            <CheckCheck className="h-3.5 w-3.5" />
          )}
        </div>
      </div>
    </div>
  );
};  
  
export default MessageBubble;