"use client";

import { CheckCheck, LoaderCircle, Mic } from "lucide-react";
import { formatTime } from "@/utils/chatHelpers";
import {
  liveLabel,
  readableTranslation,
  hasReadableTranslation,
  isTranslationFailed,
  isTranslationStale,
} from "@/lib/client/liveReducer";

const MessageBubble = ({ message, currentUserId }) => {
  const senderId = String(
    message.senderId?._id ?? message.senderId ?? ""
  );

  const isMine =
    Boolean(currentUserId) &&
    senderId === currentUserId;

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
        : readableTranslation(message)
      : "";

    const text = isLive
      ? liveText
      : message.textMessage
      ? isMine
        ? message.textMessage.originalText ||
          message.textMessage.translatedText
        : message.textMessage.translatedText ||
          message.textMessage.originalText
      : "";

    // Meaningful placeholder so a live bubble is never an empty timestamp only.
    let placeholder = "";
    if (isLive && !liveText) {
      if (message.liveState === "finalizing") placeholder = "Finalizing…";
      else if (message.liveState === "failed") placeholder = "Translation failed";
      else if (message.liveState === "interrupted") placeholder = "Interrupted";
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
    if (isLive && !isMine) {
      if (!hasReadableTranslation(message)) {
        liveNote = "Original text — translation unavailable.";
      } else if (isTranslationFailed(message) || isTranslationStale(message)) {
        liveNote =
          "Latest update couldn't be translated — showing earlier translation.";
      }
    }

  const image =
    typeof message.imageMessage === "string"
      ? message.imageMessage
      : message.imageMessage?.url;

  
  return (
    <div
      className={`flex ${
        isMine ? "justify-end" : "justify-start"
      }`}>
      <div
        className={`max-w-[88%] rounded-2xl px-4 py-3 shadow-sm sm:max-w-[75%]   ${
          isMine
            ? "rounded-br-md bg-amber-500 text-white"
            : "rounded-bl-md border border-slate-200 bg-white text-slate-800"
        }`}>
        {image && (
          <img
            src={image}
            alt="Shared image"
            className="mb-2 max-h-72 rounded-lg object-contain"
          />
        )}
  
        {(text || placeholder) && (
          <p
            className={`whitespace-pre-wrap break-words text-sm leading-6 ${
              placeholder && !text ? "italic opacity-80" : ""
            }`}
          >
            {text || placeholder}
          </p>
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
          className={`mt-1.5 flex items-center justify-end gap-1 text-[10px] ${
            isMine ? "text-blue-100" : "text-slate-400"
          }`}
        >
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