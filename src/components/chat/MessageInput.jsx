"use client";

/* eslint-disable @next/next/no-img-element */

import { useEffect, useRef, useState } from "react";
import { Image as ImageIcon, LoaderCircle, Mic, Send, Square, Trash2 } from "lucide-react";
import useAuth from "@/hooks/useAuth";
import useLiveVoice from "@/hooks/useLiveVoice";
import { IMAGE_MAX_BYTES, IMAGE_MAX_MB, IMAGE_SIZE_ERROR } from "@/lib/shared/limits";

const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp";
const IMAGE_ALLOWED = new Set(["image/jpeg", "image/png", "image/webp"]);

const formatBytes = (bytes) => {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
};

const newClientId = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `img-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const statusText = (state, active) =>
  active
    ? "Listening — sharing live · Send finishes this message"
    : state === "starting"
    ? "Starting…"
    : state === "finalizing"
    ? "Finalizing…"
    : state === "unconfirmed"
    ? "Not confirmed yet — check status"
    : state === "cancelled"
    ? "No speech detected"
    : state === "interrupted"
    ? "Interrupted"
    : state === "failed"
    ? "Translation failed"
    : "";

const MessageInput = ({
  draft,
  onDraftChange,
  onSend,
  onSendImage,
  sending,
  loadingMessages,
  receiverId,
  onRequestLanguageSetup,
}) => {
  const { user } = useAuth();
  const senderLanguage = user?.dbUser?.language;
  const [usedVoice, setUsedVoice] = useState(false);

  const fileInputRef = useRef(null);
  const [imageFile, setImageFile] = useState(null);
  const [imagePreviewUrl, setImagePreviewUrl] = useState("");
  const [imageClientId, setImageClientId] = useState("");
  const [imageStatus, setImageStatus] = useState("idle"); // idle | uploading
  const [imageError, setImageError] = useState("");

  // Release the local preview object URL on replace, remove, or unmount.
  useEffect(() => {
    if (!imagePreviewUrl) return undefined;
    return () => URL.revokeObjectURL(imagePreviewUrl);
  }, [imagePreviewUrl]);

  const pickImage = () => fileInputRef.current?.click();

  const removeImage = () => {
    setImageFile(null);
    setImagePreviewUrl("");
    setImageClientId("");
    setImageError("");
  };

  const onFileChange = (event) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // allow re-selecting the same file
    if (!file) return;

    if (!IMAGE_ALLOWED.has(file.type)) {
      setImageError("Only JPEG, PNG, or WebP images are allowed.");
      return;
    }
    if (file.size > IMAGE_MAX_BYTES) {
      setImageError(IMAGE_SIZE_ERROR);
      return;
    }

    setImageError("");
    setImageClientId(newClientId());
    setImageFile(file);
    setImagePreviewUrl(URL.createObjectURL(file));
  };

  const sendImage = async () => {
    if (!imageFile || imageStatus === "uploading") return; // no duplicate submit
    setImageStatus("uploading");
    setImageError("");
    try {
      await onSendImage?.(imageFile, imageClientId);
      removeImage();
    } catch (err) {
      // Keep the selection + draft so the user can retry.
      setImageError(
        err?.status === 413
          ? IMAGE_SIZE_ERROR
          : err?.message || "Could not send the image."
      );
    } finally {
      setImageStatus("idle");
    }
  };

  const voice = useLiveVoice({ receiverId, senderLanguage });

  const voiceActive = voice.state === "listening";
  const voiceBusy = voice.state === "finalizing";
  // A recording that has not finished yet (starting | listening). While it exists, Send is
  // the VOICE send: capture stops, pending speech is drained, the source transcript is locked
  // and handed to the translation/submission API (see useLiveVoice.send()).
  const voiceSending = voiceActive || voice.state === "starting";
  const micDisabled =
    !voice.supported || !voice.localeReady || !receiverId || voiceBusy || sending;

  const handleMic = () => {
    if (voiceActive) {
      voice.stop(); // Stop IS Send: same stop -> drain -> lock -> handoff path
    } else if (!micDisabled) {
      setUsedVoice(true);
      // Startup is async (session creation): contain any failure here instead of letting it
      // become an unhandled promise rejection.
      Promise.resolve(voice.start()).catch(() => {});
    }
  };

  // SEND & FINALIZATION TRIGGER. While a recording is in progress, pressing Send finishes the
  // VOICE message (stop capture immediately, flush the pending speech, lock the complete
  // source transcript, hand it off for translation). Any typed draft is PRESERVED — it is
  // never discarded — and can be sent with the next Send once the voice message has been
  // handed off.
  const handleComposerSubmit = (event) => {
    if (voiceSending) {
      event.preventDefault();
      voice.send();
      return;
    }
    onSend(event);
  };

  const micLabel = voiceBusy
    ? "Finalizing voice message"
    : voiceActive
    ? "Stop recording"
    : "Start voice message (shares live, then sends one message)";

  // Single compact line beneath the composer: interim transcript or brief status.
  const below =
    voice.interim ||
    (voice.state !== "idle" && voice.state !== "final"
      ? statusText(voice.state, voiceActive)
      : "");
  const showGuidance = voice.supported && voice.localeReady && !usedVoice && !voiceActive;

  return (
    <div className="border-t border-slate-200 bg-white p-3 sm:px-6 sm:py-4">
      {imageFile && (
        <div className="mx-auto mb-2 flex max-w-3xl flex-wrap items-center gap-3 rounded-2xl border border-slate-200 bg-white p-2">
          <img
            src={imagePreviewUrl}
            alt="Selected image preview"
            className="h-16 w-16 rounded-lg object-cover"
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-medium text-slate-700">
              {imageFile.name}
            </p>
            <p className="text-[11px] text-slate-400">
              {formatBytes(imageFile.size)}
            </p>
            {imageError && (
              <p className="mt-0.5 text-[11px] text-rose-600" role="alert">
                {imageError}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={removeImage}
            disabled={imageStatus === "uploading"}
            aria-label="Remove selected image"
            className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40"
          >
            <Trash2 className="h-4 w-4" />
            Remove
          </button>
          <button
            type="button"
            onClick={sendImage}
            disabled={imageStatus === "uploading"}
            aria-label="Send photo"
            className="flex items-center gap-1 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-amber-600 disabled:cursor-not-allowed disabled:bg-slate-300"
          >
            {imageStatus === "uploading" ? (
              <LoaderCircle className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            {imageStatus === "uploading" ? "Sending…" : "Send photo"}
          </button>
        </div>
      )}

      {imageError && !imageFile && (
        <p
          className="mx-auto mb-2 max-w-3xl text-center text-[11px] text-rose-600"
          role="alert"
        >
          {imageError}
        </p>
      )}

      <form
        onSubmit={handleComposerSubmit}
        className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-slate-200 bg-slate-50 p-2 focus-within:border-amber-300 focus-within:ring-4 focus-within:ring-blue-50"
      >
        <button
          type="button"
          onClick={pickImage}
          disabled={!receiverId || loadingMessages || imageStatus === "uploading"}
          title={`Attach a photo (JPEG, PNG, or WebP, up to ${IMAGE_MAX_MB} MB)`}
          aria-label="Attach a photo"
          className="mb-0.5 rounded-xl p-2 text-slate-500 transition hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <ImageIcon className="h-5 w-5" />
        </button>

        <input
          ref={fileInputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          onChange={onFileChange}
          className="hidden"
          aria-hidden="true"
          tabIndex={-1}
        />

        <textarea
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.shiftKey &&
              !event.nativeEvent.isComposing
            ) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          rows={1}
          placeholder="Write a message..."
          className="max-h-32 min-h-10 flex-1 resize-y bg-transparent px-1 py-2 text-sm leading-6 text-slate-800 outline-none placeholder:text-slate-400"
        />

        <button
          type="button"
          onClick={handleMic}
          disabled={micDisabled}
          aria-label={micLabel}
          aria-pressed={voiceActive}
          title={
            voice.supported
              ? micLabel
              : "Speech recognition is not supported in this browser"
          }
          className={`relative mb-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-40 ${
            voiceActive
              ? "bg-rose-500 text-white hover:bg-rose-600"
              : "bg-slate-100 text-slate-600 hover:bg-slate-200"
          }`}
        >
          {voiceBusy ? (
            <LoaderCircle className="h-4 w-4 animate-spin" />
          ) : voiceActive ? (
            <Square className="h-4 w-4" />
          ) : (
            <Mic className="h-4 w-4" />
          )}
          {voiceActive && (
            <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 animate-pulse rounded-full bg-rose-300 ring-2 ring-white" />
          )}
        </button>

        <button
          type="submit"
          disabled={
            voiceSending
              ? !receiverId || sending || loadingMessages
              : !draft.trim() || sending || loadingMessages
          }
          aria-label={voiceSending ? "Send voice message" : "Send message"}
          title={
            voiceSending
              ? "Send voice message — stops recording and hands off the complete transcript"
              : "Send message"
          }
          className="mb-0.5 flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-amber-500 text-white transition hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          {sending ? (
            <LoaderCircle className="h-4 w-4 animate-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
        </button>
      </form>

      <div className="mx-auto mt-1.5 max-w-3xl">
        {below ? (
          <p
            className={`truncate text-center text-[11px] ${
              voice.interim ? "italic text-slate-500" : "text-slate-400"
            }`}
            aria-live="polite"
          >
            {below}
          </p>
        ) : showGuidance ? (
          <p className="text-center text-[10px] text-slate-400">
            Voice shares your speech and its translation live, then sends one
            message — press Send to finish early.
          </p>
        ) : voice.supported && !voice.localeReady ? (
          <p className="text-center text-[10px] text-amber-700">
            Set your language in your profile to use voice.{" "}
            {onRequestLanguageSetup && (
              <button
                type="button"
                onClick={onRequestLanguageSetup}
                className="font-semibold underline"
              >
                Set language
              </button>
            )}
          </p>
        ) : !voice.supported ? (
          <p className="text-center text-[10px] text-slate-400">
            Speech recognition isn&apos;t available in this browser.
          </p>
        ) : (
          <p className="text-center text-[10px] text-slate-400">
            Enter to send, Shift + Enter for a new line
          </p>
        )}
      </div>

      {voice.error && (
        <p
          className="mx-auto mt-1 max-w-3xl text-center text-[10px] text-rose-600"
          role="alert"
        >
          {voice.error}
          {voice.state === "failed" && (
            <button
              type="button"
              onClick={() => voice.retry()}
              className="ml-2 font-semibold underline"
            >
              Retry
            </button>
          )}
          {voice.canRecheck && (
            <button
              type="button"
              onClick={() => voice.recheck()}
              className="ml-2 font-semibold underline"
            >
              Recheck
            </button>
          )}
        </p>
      )}
    </div>
  );
};

export default MessageInput;
