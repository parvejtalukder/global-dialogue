import { DELETED_MESSAGE_PLACEHOLDER } from "@/lib/shared/messages";

export const getId = (person) => String(person?._id ?? person?.id ?? "");

export const formatTime = (value) => {
    if (!value) return "";
    const date = new Date(value);
    
    if (Number.isNaN(date.getTime())) return "";
    if (date.toDateString() === new Date().toDateString()) {
        return date.toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        });
    }
    return date.toLocaleDateString([], {
        month: "short",
        day: "numeric",
    });
};

// List preview. A deleted last message wins over EVERY other decoration: the server
// already suppresses the voice/image markers on it, and the placeholder is the only
// thing that may describe a message whose content no longer exists.
export const getPreview = (person) =>
    person?.lastMessageIsDeleted ? DELETED_MESSAGE_PLACEHOLDER
    : person?.lastMessageIsImage ? "Photo" 
    : person?.lastMessageIsVoice ? (person.lastMessage || "Voice message")
    : person?.lastMessage || "Start a conversation";

export const getInitials = (name) =>
    (name || "?").trim().charAt(0).toUpperCase();
