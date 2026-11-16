"use client";

import MessageBubble from "@/components/chat/MessageBubble";
import MessageBoundary from "@/components/chat/MessageBoundary";
import { LoaderCircle, MessageCircle } from "lucide-react";

const MessageList = ({
  messages,
  loadingMessages,
  currentUserId,
  personName,
  bottomRef,
  onRequestDelete,
  deletingMessageId,
  onSaveEdit,
  savingEditId,
}) => {
  return (
    <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6">
      <div className="mx-auto flex max-w-3xl flex-col gap-4">
        {loadingMessages ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-500">
            <LoaderCircle className="h-5 w-5 animate-spin text-amber-500" />
            Loading messages...
          </div>
        ) : messages.length === 0 ? (
          <div className="py-16 text-center">
            <MessageCircle className="mx-auto h-10 w-10 text-slate-300" />
            <p className="mt-4 font-semibold text-slate-700">
              Start your conversation
            </p>
            <p className="mt-1 text-sm text-slate-500">
              Send the first message to {personName}.
            </p>
          </div>
        ) : (
          messages.map((message, index) => (
            // One bad record can only cost its OWN bubble (see MessageBoundary).
            <MessageBoundary key={message._id || `${message.createdAt}-${index}`}>
              <MessageBubble
                message={message}
                currentUserId={currentUserId}
                onRequestDelete={onRequestDelete}
                deleting={
                  Boolean(deletingMessageId) &&
                  String(message._id ?? "") === String(deletingMessageId)
                }
                onSaveEdit={onSaveEdit}
                savingEdit={
                  Boolean(savingEditId) &&
                  String(message._id ?? "") === String(savingEditId)
                }
              />
            </MessageBoundary>
          ))
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
};

export default MessageList;
