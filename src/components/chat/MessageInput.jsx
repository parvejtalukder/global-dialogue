"use client";

import { useState } from "react";
import { Image as ImageIcon, LoaderCircle, Mic, Send, Square } from "lucide-react";
import useAuth from "@/hooks/useAuth";
import useLiveVoice from "@/hooks/useLiveVoice";

const statusText = (state, active) =>
  active
    ? "Listening — sharing live"
    : state === "finalizing"
    ? "Finalizing…"
    : state === "interrupted"
    ? "Interrupted"
    : state === "failed"
    ? "Translation failed"
    : "";

const MessageInput = ({
  draft,
  onDraftChange,
  onSend,
  sending,
  loadingMessages,
  receiverId,
  onRequestLanguageSetup,
}) => {
  const { user } = useAuth();
  const senderLanguage = user?.dbUser?.language;
  const [usedVoice, setUsedVoice] = useState(false);

  const voice = useLiveVoice({ receiverId, senderLanguage });

  const voiceActive = voice.state === "listening";
  const voiceBusy = voice.state === "finalizing";
  const micDisabled =
    !voice.supported || !voice.localeReady || !receiverId || voiceBusy || sending;

  const handleMic = () => {
    if (voiceActive) {
      voice.stop();
    } else if (!micDisabled) {
      setUsedVoice(true);
      voice.start();
    }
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
      <form
        onSubmit={onSend}
        className="mx-auto flex max-w-3xl items-end gap-2 rounded-2xl border border-slate-200 bg-slate-50 p-2 focus-within:border-amber-300 focus-within:ring-4 focus-within:ring-blue-50"
      >
        <button
          type="button"
          title="Image uploads are not connected yet"
          aria-label="Image uploads not available"
          className="mb-0.5 rounded-xl p-2 text-slate-400"
        >
          <ImageIcon className="h-5 w-5" />
        </button>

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
          disabled={!draft.trim() || sending || loadingMessages}
          aria-label="Send message"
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
            message.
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
