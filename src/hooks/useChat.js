"use client";

import useAuth from "@/hooks/useAuth";
import useChatSocket from "@/hooks/useChatSocket";
import apiFetch from "@/utils/apiFetch";
import { applyLiveDelta, applyLiveMessage } from "@/lib/client/liveReducer";
import { uniqueMessages, mergeMessages, applyMessageDeleted, applyMessageEdited } from "@/lib/client/messages";
import { getId, getPreview } from "@/utils/chatHelpers";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";


const useChat = () => {
    const { loading, user } = useAuth();
    const dbUser = user?.dbUser;
    const socket = useChatSocket();
    const [showLanguagePopup, setShowLanguagePopup] = useState(false);
    const [activeTab, setActiveTab] = useState("conversations");
    const [conversations, setConversations] = useState([]);
    const [users, setUsers] = useState([]);
    const [selectedUser, setSelectedUser] = useState(null);
    const [messages, setMessages] = useState([]);
    const [search, setSearch] = useState("");
    const [draft, setDraft] = useState("");
    const [loadingList, setLoadingList] = useState(false);
    const [loadingMessages, setLoadingMessages] = useState(false);
    const [sending, setSending] = useState(false);
    const [error, setError] = useState("");
    const [mobileChatOpen, setMobileChatOpen] = useState(false);
    const [connectionStatus, setConnectionStatus] = useState("connecting");
    const [recovered, setRecovered] = useState(0);
    // Soft delete: the id whose DELETE is in flight (one at a time, so the UI can show a
    // spinner on it) and the message awaiting confirmation (confirmation is a UI concern,
    // the request itself fires only after the user agrees).
    const [deletingMessageId, setDeletingMessageId] = useState("");
    const [pendingDelete, setPendingDelete] = useState(null);
    // Text edit: the id whose PATCH is in flight (so the bubble can show a spinner and
    // refuse a second submit) - the edit draft itself lives in the bubble.
    const [savingEditId, setSavingEditId] = useState("");
    const bottomRef = useRef(null);
    const requestIdRef = useRef(0);
    const activeChatIdRef = useRef("");
    const messagesRef = useRef([]);
    // Message ids whose settled voice preview has already been folded into the conversation
    // list, so a live session refreshes the sidebar at most once.
    const refreshedLiveIdsRef = useRef(new Set());

    // Cursor source for bounded DM catch-up after a (re)connect.
    useEffect(() => {
        messagesRef.current = messages;
    }, [messages]);

    useEffect(() => {
        if (!loading && dbUser && !dbUser.language) {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setShowLanguagePopup(true);
        }
    }, [loading, dbUser]);

    const loadConversations = useCallback(async () => {
        const data = await apiFetch("/messages/conversations");
        setConversations(data.conversations ?? []);
    }, []);

    
    useEffect(() => {
      if (!socket || !dbUser?._id) return;
      const handleNewMessage = (message) => {

        const myId = String(dbUser._id);
        const senderId = String(
          message.senderId?._id ?? message.senderId ?? ""
        );

        const receiverId = String(
          message.receiverId?._id ?? message.receiverId ?? ""
        );

        // const selectedId = getId(selectedUser);
        const selectedId = activeChatIdRef.current;
        const involvesMe = senderId === myId || receiverId === myId;

        if (!involvesMe) return;

        const belongsToOpenChat =
          selectedId &&
          (
            (senderId === myId && receiverId === selectedId) ||
            (senderId === selectedId && receiverId === myId)
          );

        if (belongsToOpenChat) {
          setMessages((previous) =>
            uniqueMessages(previous, message)
          );
        }

        loadConversations().catch((error) => {
          console.error("Conversation refresh failed:", error);
        });
      };


      const handleMessageTranslated = ({ _id, translatedText }) => {
        setMessages((previous) =>
          previous.map((message) => {
            if (String(message._id) !== String(_id)) {
              return message;
            }

            // TERMINAL: a deleted message refuses a late translation, so an event that
            // crossed the delete on the wire cannot refill the cleared bubble.
            if (message.isDeleted === true) {
              return message;
            }
      
            return {
              ...message,
              textMessage: {
                ...message.textMessage,
                translatedText,
                translationStatus: "done",
              },
            };
          })
        );
      
        setConversations((previous) =>
          previous.map((conversation) => {
            if (String(conversation.lastMessageId) !== String(_id)) {
              return conversation;
            }
      
            if (
              String(conversation.lastMessageSenderId) ===
              String(dbUser._id)
            ) {
              return conversation;
            }
      
            return {
              ...conversation,
              lastMessage: translatedText,
            };
          })
        );
      };

      const handleMessageTranslationFailed = ({ _id }) => {
        setMessages(
            (previous) => 
                previous.map((message) => {
                    if (String(message._id) !== String(_id)) {
                        return message;
                    }

                    // TERMINAL: a deleted message has no content left to label.
                    if (message.isDeleted === true) {
                        return message;
                    }

                    return {
                        ...message,
                        textMessage: {
                            ...message.textMessage,
                            translationStatus: "failed",
                        },
                    }

                } )
        )
      }

      // A record may only touch the OPEN conversation, and only if it involves me. This
      // is the same rule as `newMessage`; it is applied to live updates and to catch-up
      // pages so a live bubble from ANOTHER partner can never contaminate the
      // conversation currently on screen (or the previews derived from it).
      const belongsToOpenConversation = (message) => {
        const myId = String(dbUser._id);
        const sender = String(message?.senderId?._id ?? message?.senderId ?? "");
        const receiver = String(message?.receiverId?._id ?? message?.receiverId ?? "");
        const selectedId = activeChatIdRef.current;
        if (!selectedId) return false;
        if (sender !== myId && receiver !== myId) return false;
        return (
          (sender === myId && receiver === selectedId) ||
          (sender === selectedId && receiver === myId)
        );
      };

      const handleLiveMessage = (incoming) => {
        if (!belongsToOpenConversation(incoming)) return;
        setMessages((previous) => applyLiveMessage(previous, incoming));
        // A voice message contributes its preview to the conversation list ONLY once it is
        // settled (the text is stable then), and the list is refreshed AT MOST ONCE per
        // message so a live session's many intermediate snapshots cannot hammer the API.
        const settled =
          incoming?.liveState === "final" ||
          incoming?.liveState === "failed" ||
          incoming?.liveState === "interrupted" ||
          incoming?.liveState === "cancelled";
        const key = String(incoming?._id ?? "");
        if (settled && key && !refreshedLiveIdsRef.current.has(key)) {
          refreshedLiveIdsRef.current.add(key);
          loadConversations().catch(() => {});
        }
      };

      // PROGRESSIVE translation output: the receiver's bubble updates WHILE the sender is
      // still speaking. Targeted by message id, ordered by (revision, attempt, seq).
      const handleLiveDelta = (delta) => {
        if (!delta || !delta.messageId) return;
        setMessages((previous) => applyLiveDelta(previous, delta));
      };

      // SOFT DELETE fan-out. The echo is THIN (identity + flag) and may arrive BEFORE the
      // DELETE response, so it runs through the same idempotent reducer as the local
      // optimistic apply - applying it twice is a no-op. It is deliberately NOT scoped to
      // the open conversation: the reducer only touches ids already on screen, so a
      // foreign id cannot contaminate anything, while the sidebar preview must be
      // refreshed for the sender AND the receiver.
      const handleMessageDeleted = (message) => {
        if (!message?._id) return;
        setMessages((previous) => applyMessageDeleted(previous, message));
        loadConversations().catch((error) => {
          console.error("Conversation refresh failed:", error);
        });
      };

      // TEXT EDIT fan-out. Like the delete echo it is NOT scoped to the open conversation:
      // the reducer only touches ids already on screen, so a foreign id cannot contaminate
      // anything, while the sidebar preview must be refreshed for BOTH sides (the sender
      // edited their own words; the receiver reads the new translation).
      const handleMessageEdited = (message) => {
        if (!message?._id) return;
        setMessages((previous) => applyMessageEdited(previous, message));
        loadConversations().catch((error) => {
          console.error("Conversation refresh failed:", error);
        });
      };

      // BOUNDED missed-update recovery: (updatedAt, id) cursor + pagination, so a
      // page boundary cannot lose an update. Participant-only endpoint, capped.
      const handleConnect = async () => {
        setConnectionStatus("connected");
        try {
          let cursor = null;
          for (const m of messagesRef.current) {
            const u = m?.updatedAt || m?.createdAt;
            if (!u) continue;
            if (!cursor || new Date(u).getTime() > new Date(cursor.updatedAt).getTime()) {
              cursor = { updatedAt: u, id: m?._id };
            }
          }
          let recoveredCount = 0;
          for (let page = 0; page < 5; page += 1) {
            const qs = new URLSearchParams({ limit: "100" });
            if (cursor?.updatedAt) {
              qs.set("since", new Date(cursor.updatedAt).toISOString());
              qs.set("sinceId", String(cursor.id ?? ""));
            }
            const res = await apiFetch(`/messages/updates?${qs.toString()}`);
            const missed = res?.data?.messages ?? [];
            const relevant = missed.filter(
              (m) => m.kind !== "live" || belongsToOpenConversation(m)
            );
            if (relevant.length) {
              setMessages((previous) => mergeMessages(previous, relevant));
              recoveredCount += relevant.length;
            }
            if (!res?.data?.hasMore || !res?.data?.nextCursor) break;
            cursor = res.data.nextCursor;
          }
          if (recoveredCount) setRecovered(recoveredCount);
        } catch {
          // best-effort: history reloads still cover the visible chat
        }
      };
      const handleDisconnect = () => setConnectionStatus("reconnecting");
      const handleConnectError = () => setConnectionStatus("offline");

      socket.on("newMessage", handleNewMessage);
      socket.on("messageTranslated", handleMessageTranslated);
      socket.on("messageTranslationFailed", handleMessageTranslationFailed);
      socket.on("liveMessage", handleLiveMessage);
      socket.on("liveTranslationDelta", handleLiveDelta);
      socket.on("message_deleted", handleMessageDeleted);
      socket.on("messageEdited", handleMessageEdited);
      socket.on("connect", handleConnect);
      socket.on("disconnect", handleDisconnect);
      socket.on("connect_error", handleConnectError);

      return () => {
        socket.off("newMessage", handleNewMessage);
        socket.off("messageTranslated", handleMessageTranslated);
        socket.off("messageTranslationFailed", handleMessageTranslationFailed);
        socket.off("liveMessage", handleLiveMessage);
        socket.off("liveTranslationDelta", handleLiveDelta);
        socket.off("message_deleted", handleMessageDeleted);
        socket.off("messageEdited", handleMessageEdited);
        socket.off("connect", handleConnect);
        socket.off("disconnect", handleDisconnect);
        socket.off("connect_error", handleConnectError);
      };

    }, [socket, dbUser?._id, loadConversations]);

    useEffect(() => {
        if (loading || !user) return;

        let cancelled = false;

        const run = async () => {
        setLoadingList(true);
        setError("");

        try {
            const data = await apiFetch("/messages/conversations");
            if (!cancelled) {
            setConversations(data.conversations ?? []);
            }
        } catch (err) {
            if (!cancelled) {
            setError(err.message || "Could not load conversations.");
            }
        } finally {
            if (!cancelled) setLoadingList(false);
        }
        };

        run();
        return () => {
        cancelled = true;
        };
    }, [loading, user]);

    useEffect(() => {
        if (loading || !user || activeTab !== "users") return;
        let cancelled = false;
        const run = async () => {
        setLoadingList(true);
        setError("");

        try {
            const data = await apiFetch("/messages/users");
            if (!cancelled) setUsers(data.users ?? []);
        } catch (err) {
            if (!cancelled) {
            setError(err.message || "Could not load users.");
            }
        } finally {
            if (!cancelled) setLoadingList(false);
        }
        };

        run();

        return () => {
        cancelled = true;
        };
    }, [activeTab, loading, user]);

    const openChat = useCallback(
        async (person) => {
        const id = getId(person);

        if (!id) {
            setError("This user has no valid database ID.");
            return;
        }

        const requestId = ++requestIdRef.current;

        activeChatIdRef.current = id;
        

        setSelectedUser(person);
        setMobileChatOpen(true);
        setMessages([]);
        setLoadingMessages(true);
        setError("");

        try {
            const data = await apiFetch(`/messages/${encodeURIComponent(id)}`);

            if (requestId === requestIdRef.current) {
               setMessages((previous) =>
                 mergeMessages(data.messages ?? [], previous)
               );
            }
        } catch (err) {
            if (requestId === requestIdRef.current) {
            setError(err.message || "Could not load messages.");
            }
        } finally {
            if (requestId === requestIdRef.current) {
            setLoadingMessages(false);
            }
        }
        },
        []
    );

    useEffect(() => {
        bottomRef.current?.scrollIntoView({ behavior: "smooth" });
    }, [messages, loadingMessages]);

    const handleLanguageSelect = (language) => {
        console.log("Selected language:", language);
        setShowLanguagePopup(false);
    };

    const handleSend = async (event) => {
        event.preventDefault();

        const text = draft.trim();
        const receiverId = getId(selectedUser);

        if (!text || !receiverId || sending) return;

        setSending(true);
        setError("");

        try {
        const data = await apiFetch(
            `/messages/send/${encodeURIComponent(receiverId)}`,
            {
            method: "POST",
            body: JSON.stringify({ text }),
            }
        );

        if (data.data) {
            setMessages((previous) =>
                uniqueMessages(previous, data.data)
            );
        }

        setDraft("");
        void loadConversations().catch((error) => {
          console.error("Conversation refresh failed:", error);
        });

        } catch (err) {
        setError(err.message || "Could not send the message.");
        } finally {
        setSending(false);
        }
    };

    const handleSendImage = useCallback(
        async (file, clientId) => {
        const receiverId = getId(selectedUser);

        if (!receiverId) {
            throw new Error("Select a conversation first.");
        }

        const form = new FormData();
        form.append("image", file);
        if (clientId) form.append("clientId", clientId);

        const data = await apiFetch(
            `/messages/image/${encodeURIComponent(receiverId)}`,
            { method: "POST", body: form }
        );

        if (data.data) {
            setMessages((previous) => uniqueMessages(previous, data.data));
        }

        void loadConversations().catch((error) => {
          console.error("Conversation refresh failed:", error);
        });

        return data.data;
        },
        [selectedUser, loadConversations]
    );

    // ---- SOFT DELETE -----------------------------------------------------------
    // Each step has exactly one job: `requestDeleteMessage` only opens the confirmation
    // (opening a dialog must never touch the network), `deleteMessage` performs the
    // delete, and `confirmDeleteMessage` wires the two together for the dialog.
    //
    // The apply is NOT optimistic, on purpose: the reducer DESTROYS the content slots
    // (mirroring the server), so there is nothing to roll back with if the request
    // fails. The bubble shows a spinner while the request is in flight instead, and the
    // `message_deleted` echo usually lands first anyway (the server fans out before it
    // responds), which is why the local apply is idempotent.
    const requestDeleteMessage = useCallback((message) => {
        const id = String(message?._id ?? "");
        // Guard for a stale click: a deleted message has no second delete to confirm.
        if (!id || message?.isDeleted === true) return;
        setError("");
        setPendingDelete(message);
    }, []);

    const cancelDeleteMessage = useCallback(() => {
        setPendingDelete(null);
    }, []);

    const deleteMessage = useCallback(
        async (message) => {
        const id = String(message?._id ?? "");
        if (!id) return;

        setDeletingMessageId(id);
        setError("");

        try {
            const data = await apiFetch(`/messages/${encodeURIComponent(id)}`, {
                method: "DELETE",
            });

            // The response is the PUBLIC deleted shape (identity + flag, never content),
            // so it feeds the same reducer the socket echo uses.
            setMessages((previous) =>
                applyMessageDeleted(
                    previous,
                    data?.data ?? { _id: id, isDeleted: true }
                )
            );

            // The preview in the list cannot be patched from this payload (it carries no
            // text), so the authoritative list is re-read - the same recovery every other
            // write path in this hook relies on.
            void loadConversations().catch((error) => {
                console.error("Conversation refresh failed:", error);
            });
        } catch (err) {
            setError(err.message || "Could not delete the message.");
        } finally {
            setDeletingMessageId("");
        }
        },
        [loadConversations]
    );

    // ---- TEXT EDIT ---------------------------------------------------------------
    // Sender-only (the server re-checks) and text-only. The apply is NOT optimistic: the
    // PATCH response IS the authoritative edited shape, and the `messageEdited` echo
    // usually lands first anyway, which is why the local apply is idempotent. The promise
    // REJECTS on failure so an inline editor can keep the user's draft instead of silently
    // discarding it.
    const editMessage = useCallback(
        async (message, newText) => {
        const id = String(message?._id ?? "");
        const text = String(newText ?? "").trim();
        if (!id || !text || message?.isDeleted === true) return null;

        setSavingEditId(id);
        setError("");

        try {
            const data = await apiFetch(`/messages/${encodeURIComponent(id)}`, {
                method: "PATCH",
                body: JSON.stringify({ text }),
            });

            setMessages((previous) => applyMessageEdited(previous, data?.data));

            // The sidebar preview carries the original words too, so it is re-read - the
            // same recovery every other write path in this hook relies on.
            void loadConversations().catch((error) => {
                console.error("Conversation refresh failed:", error);
            });

            return data?.data ?? null;
        } catch (err) {
            setError(err.message || "Could not edit the message.");
            throw err;
        } finally {
            setSavingEditId("");
        }
        },
        [loadConversations]
    );

    const confirmDeleteMessage = useCallback(async () => {
        const message = pendingDelete;
        if (!message) return;
        // The dialog stays OPEN while the request is in flight (its Delete button shows the
        // spinner) and closes once the outcome is known: success or failure, the user is
        // returned to the conversation - a failure surfaces in the error banner, not as a
        // dialog that silently refuses to close.
        await deleteMessage(message);
        setPendingDelete(null);
    }, [pendingDelete, deleteMessage]);

    const currentUserId = String(dbUser?._id ?? "");

    const visiblePeople = useMemo(() => {
        const source =
        activeTab === "conversations" ? conversations : users;

        const query = search.trim().toLowerCase();

        return source.filter((person) => {
        if (getId(person) === currentUserId) return false;

        return (
            !query ||
            (person.displayName || "").toLowerCase().includes(query) ||
            (person.email || "").toLowerCase().includes(query) ||
            getPreview(person).toLowerCase().includes(query)
        );
        });
    }, [activeTab, conversations, users, search, currentUserId]);

    const handleTabChange = useCallback((tab) => {
        setActiveTab(tab);
        setSearch("");
        setError("");
    }, []);

    const handleFindPeople = useCallback(() => {
        setActiveTab("users");
    }, []);

    const dismissError = useCallback(() => {
        setError("");
    }, []);

    const closeMobileChat = useCallback(() => {
        setMobileChatOpen(false);
    }, []);

    return {
        loading,
        user,
        dbUser,
        socket,

        showLanguagePopup,
        setShowLanguagePopup,
        handleLanguageSelect,

        activeTab,
        handleTabChange,
        handleFindPeople,

        conversations,
        users,
        visiblePeople,
        loadConversations,

        search,
        setSearch,

        selectedUser,
        openChat,
        closeMobileChat,
        mobileChatOpen,
        connectionStatus,
        recovered,

        messages,
        loadingMessages,
        currentUserId,
        sending,
        draft,
        setDraft,
        handleSend,
        handleSendImage,

        requestDeleteMessage,
        cancelDeleteMessage,
        confirmDeleteMessage,
        pendingDelete,
        deletingMessageId,

        // Text edit (sender-only, text-only): PATCH /messages/<messageId>.
        editMessage,
        savingEditId,

        error,
        dismissError,

        loadingList,
        bottomRef,
    };
};

export default useChat;
