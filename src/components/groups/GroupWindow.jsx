"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Ban,
  ChevronLeft,
  Ellipsis,
  Image as ImageIcon,
  LoaderCircle,
  Mic,
  MoveRight,
  Pencil,
  Radio,
  Send,
  Settings,
  Timer,
  Trash2,
  UserMinus,
  Users,
  Video,
  X,
} from "lucide-react";

import Drawer from "./Drawer";
import MeetingPanel from "./MeetingPanel";
import CaptionBoard from "./CaptionBoard";
import MessageImage from "@/components/chat/MessageImage";
import { readerText } from "@/lib/client/groupReducer";
import { DELETED_MESSAGE_PLACEHOLDER, isDeletedMessage } from "@/lib/shared/messages";
import { IMAGE_MAX_BYTES, IMAGE_SIZE_ERROR } from "@/lib/shared/limits";
import { TURN_LIMIT_CHOICES_MS, turnLimitLabel } from "@/lib/client/groupTimer";
import { meetingShellLayout } from "@/lib/client/meeting";
import { connectionLabel } from "@/lib/client/realtimeSocket";

const IMAGE_ACCEPT = "image/jpeg,image/png,image/webp";
const IMAGE_ALLOWED = new Set(["image/jpeg", "image/png", "image/webp"]);

const newImageClientId = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `img-${Date.now()}-${Math.random().toString(36).slice(2)}`;

const MemberAvatar = ({ name, photoURL, size = 24 }) => {
  const [failed, setFailed] = useState(false);
  const initials = (name || "?").trim().charAt(0).toUpperCase() || "?";
  const showImage = photoURL && !failed;
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-amber-100 text-[10px] font-bold text-amber-700"
      style={{ width: size, height: size }}
    >
      {showImage ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photoURL} alt="" className="h-full w-full object-cover" onError={() => setFailed(true)} />
      ) : (
        initials
      )}
    </span>
  );
};

// Text + image composer. It is rendered for every MEMBER: the show has no rigid floor hand-off
// and the server translates a typed message exactly like a spoken turn.
const GroupComposer = ({ sending, onSendText, onSendImage }) => {
  const [draft, setDraft] = useState("");
  const [file, setFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState("");
  const [clientId, setClientId] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const fileRef = useRef(null);

  // Release the local preview object URL on replace, remove, or unmount.
  useEffect(() => {
    if (!previewUrl) return undefined;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const clearImage = () => {
    setFile(null);
    setPreviewUrl("");
    setClientId("");
    setError("");
  };

  const onFileChange = (event) => {
    const picked = event.target.files?.[0];
    event.target.value = ""; // allow re-selecting the same file
    if (!picked) return;
    if (!IMAGE_ALLOWED.has(picked.type)) {
      setError("Only JPEG, PNG, or WebP images are allowed.");
      return;
    }
    if (picked.size > IMAGE_MAX_BYTES) {
      setError(IMAGE_SIZE_ERROR);
      return;
    }
    setError("");
    setClientId(newImageClientId());
    setFile(picked);
    setPreviewUrl(URL.createObjectURL(picked));
  };

  const submitText = async (event) => {
    event.preventDefault();
    const value = draft.trim();
    if (!value || sending) return;
    try {
      await onSendText?.(value);
      setDraft("");
    } catch {
      // The hook already surfaced the reason in the room's error line; keep the draft so
      // the user does not have to retype their message.
    }
  };

  const submitImage = async () => {
    if (!file || uploading) return; // no duplicate submit
    setUploading(true);
    setError("");
    try {
      await onSendImage?.(file, clientId);
      clearImage();
    } catch (err) {
      // Keep the selection so the user can retry without re-picking the file.
      setError(
        err?.status === 413 ? IMAGE_SIZE_ERROR : err?.message || "Could not send the image."
      );
    } finally {
      setUploading(false);
    }
  };

  const busy = sending || uploading;

  return (
    <div className="mx-auto mb-2 w-full max-w-3xl">
      {file && (
        <div className="mb-2 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 p-2">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={previewUrl} alt="Selected image preview" className="h-14 w-14 rounded-lg object-cover" />
          <span className="min-w-0 flex-1 truncate text-xs text-slate-600">Image ready to send</span>
          <button
            type="button"
            onClick={submitImage}
            disabled={busy}
            className="flex min-h-9 items-center gap-1 rounded-lg bg-amber-500 px-3 text-xs font-semibold text-white hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-50"
          >
            {uploading && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
            Send image
          </button>
          <button
            type="button"
            onClick={clearImage}
            disabled={uploading}
            aria-label="Remove the selected image"
            className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {error && (
        <p className="mb-1 text-[11px] text-rose-600" role="alert">
          {error}
        </p>
      )}

      <form onSubmit={submitText} className="flex items-end gap-2">
        <input
          ref={fileRef}
          type="file"
          accept={IMAGE_ACCEPT}
          onChange={onFileChange}
          className="hidden"
          aria-hidden="true"
          tabIndex={-1}
        />
        <button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={busy}
          aria-label="Attach an image to your message"
          title="Attach an image"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-40"
        >
          <ImageIcon className="h-5 w-5" />
        </button>

        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Type a message to the group…"
          aria-label="Message text"
          className="min-h-11 min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 text-sm text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        />

        <button
          type="submit"
          disabled={!draft.trim() || busy}
          aria-label="Send message"
          title="Send message"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-amber-500 text-white hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:bg-slate-300"
        >
          {sending ? <LoaderCircle className="h-5 w-5 animate-spin" /> : <Send className="h-5 w-5" />}
        </button>
      </form>

      <p className="mt-1 text-center text-[10px] text-slate-400">
        Your message is translated for every member.
      </p>
    </div>
  );
};

const fmtTime = (value) => {
  try {
    return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
};

const GroupWindow = ({
  detail,
  turns,
  joinRequests,
  isAdmin,
  currentUserId,
  readerLanguage = "",
  languageBusy = false,
  languageNotice = "",
  speaking,
  busy,
  error,
  onClose,
  onLeave,
  onStart,
  onStop,
  onGrant,
  onEnd,
  onTransfer,
  onRemove,
  onAssignAdmin,
  onDecide,
  onRaiseHand,
  onLowerHand,
  onRemoveHand,
  onClearHands,
  onSetTurnLimit,
  onSendMessage,
  onSendMessageImage,
  onEditMessage,
  onDeleteMessage,
  sendingMessage = false,
  deletingMessageId = "",
  isSystemAdmin,
  connectionStatus = "connected",
  recovered = 0,
  // SHOW CONTROLS (moderator) + the host "mute all" / "allow mics" broadcast stamps.
  officialMode = true,
  muteAllAt = 0,
  allowMicsAt = 0,
  meetingInfo = null,
  onSetOfficialMode,
  onMuteAll,
  onAllowGuestMics,
  // Reported upward so the chat page can retire the leftmost list while the meeting is open.
  onMeetingOpenChange,
}) => {
  // Unmounting the room (back to the list / another group) must never leave the page thinking a
  // call is still on, otherwise the left sidebar would stay hidden for the next group.
  useEffect(() => () => onMeetingOpenChange?.(false), [onMeetingOpenChange]);
  const [panel, setPanel] = useState(null); // null | "more" | "details" | "manage"
  const [confirm, setConfirm] = useState(null); // { kind: "leave" } | { kind: "remove", userId, name } | { kind: "delete", turnId }
  const [atBottom, setAtBottom] = useState(true);
  const [newUpdates, setNewUpdates] = useState(0);
  // Inline text editor: one message at a time, keyed by turnId, with its own busy/error so
  // a failed save keeps the user's words (the room's `error` line explains the failure).
  const [editing, setEditing] = useState(null); // { turnId, text } | null
  const [editBusy, setEditBusy] = useState(false);
  const [editError, setEditError] = useState("");
  // Video meeting panel. Rendered ONLY for the default group (group.meetingEnabled) - the
  // server refuses meeting operations for every other group, so the control is hidden
  // rather than shown-but-broken.
  const [meetingOpen, setMeetingOpen] = useState(false);
  // True while the user is CONNECTED to the meeting. The meeting then owns the microphone,
  // so the chat footer retires its own Start/Stop speaking button (one unified mic).
  const [meetingConnected, setMeetingConnected] = useState(false);
  const scrollRef = useRef(null);
  const bottomRef = useRef(null);

  const group = detail?.group;
  const members = useMemo(() => detail?.members || [], [detail]);
  const hands = useMemo(() => detail?.hands || [], [detail]);
  const floor = useMemo(() => detail?.floor || { state: "idle", speakerId: null, turnId: null }, [detail]);
  const me = members.find((m) => m.userId === currentUserId);
  const speakerId = floor.speakerId;
  // The room HOST (a group admin) is the stage's silent fallback after the floor holder, so a
  // quiet show still frames the person running it instead of an arbitrary tile.
  const hostMember = useMemo(() => members.find((m) => m.role === "groupAdmin") || null, [members]);
  const orderedHands = useMemo(() => [...hands].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)), [hands]);

  // THE SHOW LAYOUT. While the call is open the stage + Caption Board are the WHOLE surface:
  // the text timeline and composer are not rendered (`meetingShellLayout`), so a live show never
  // shows a chat panel or pops a phone keyboard. Closing the call restores the chat immediately.
  const showMeeting = Boolean(group?.meetingEnabled) && meetingOpen;
  const shell = meetingShellLayout({ meetingOpen: showMeeting });

  // What THIS member reads the room in. Locked to the saved profile language by the
  // hook — the room has no language selector — so the transcript simply renders in it.
  // `|| "en"` only covers the first paint before the hook has a group open.
  const readingLanguage = readerLanguage || "en";

  // Values for the moderator's cap selector: the standard choices plus whatever a
  // custom value is actually stored (so the select never misrepresents the server).
  const storedLimit = Number(group?.turnLimitMs) || 0;
  const limitChoices = useMemo(
    () => (TURN_LIMIT_CHOICES_MS.includes(storedLimit) ? TURN_LIMIT_CHOICES_MS : [...TURN_LIMIT_CHOICES_MS, storedLimit].sort((a, b) => a - b)),
    [storedLimit]
  );

  // Auto-scroll ONLY near the bottom; otherwise surface a new-updates indicator. While the show
  // is open the timeline is unmounted, so the effect is dormant. When the chat RETURNS (meeting
  // closed/left) it snaps to the latest without inventing a phantom "new update".
  const wasChatVisibleRef = useRef(shell.chatVisible);
  useEffect(() => {
    if (!shell.chatVisible) {
      wasChatVisibleRef.current = false;
      return;
    }
    const returning = !wasChatVisibleRef.current;
    wasChatVisibleRef.current = true;
    if (returning || atBottom) {
      bottomRef.current?.scrollIntoView({ block: "end" });
      setNewUpdates(0);
      if (returning && !atBottom) setAtBottom(true);
    } else {
      setNewUpdates((n) => n + 1);
    }
  }, [turns, atBottom, shell.chatVisible]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    setAtBottom(near);
    if (near) setNewUpdates(0);
  };

  const jumpToLatest = () => {
    bottomRef.current?.scrollIntoView({ block: "end" });
    setAtBottom(true);
    setNewUpdates(0);
  };

  // ---- inline text edit (TEXT messages only, and only my own - the server re-checks) ----
  const startEdit = (turn) => {
    setEditError("");
    const original = turn.transcript?.originalText || "";
    setEditing({ turnId: turn.turnId, text: original, original });
  };

  const cancelEdit = () => {
    setEditing(null);
    setEditError("");
  };

  const saveEdit = async () => {
    if (!editing) return;
    const next = String(editing.text || "").trim();
    if (!next) {
      setEditError("Message text is required.");
      return;
    }
    // An unchanged draft is a no-op, not a request.
    if (next === String(editing.original || "").trim()) {
      cancelEdit();
      return;
    }
    setEditBusy(true);
    try {
      await onEditMessage?.(editing.turnId, next);
      setEditing(null);
      setEditError("");
    } catch (err) {
      // Keep the draft on screen so a retry never loses the user's words.
      setEditError(err?.message || "Could not edit the message.");
    } finally {
      setEditBusy(false);
    }
  };

  const confirmDeleteMessage = (turnId) => {
    // The request itself fires only after the user agrees; a rejection is swallowed here
    // because the hook already reported it in the room's error line.
    void Promise.resolve(onDeleteMessage?.(turnId)).catch(() => {});
  };

  // Meetings exist ONLY in the default Global Dialogue group. `showMeeting` is DERIVED, so
  // no effect has to reset state: switching to a non-default room simply unmounts the panel
  // (whose unmount cleanup disconnects the SFU room).
  const meetingEnabled = Boolean(group?.meetingEnabled);

  // SWITCHING ROOMS ends the call: the SFU connection belongs to one group, and the chat page's
  // left list must come back. Kept ABOVE the loading return so hook order never changes.
  const meetingGroupId = group?._id || "";
  const previousMeetingGroupRef = useRef(meetingGroupId);
  useEffect(() => {
    if (previousMeetingGroupRef.current === meetingGroupId) return;
    previousMeetingGroupRef.current = meetingGroupId;
    /* eslint-disable react-hooks/set-state-in-effect -- group switch is an external event */
    if (meetingOpen) {
      setMeetingOpen(false);
      setMeetingConnected(false);
      onMeetingOpenChange?.(false);
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [meetingGroupId, meetingOpen, onMeetingOpenChange]);

  if (!group) {
    return (
      <section className="flex min-w-0 flex-1 flex-col items-center justify-center bg-slate-50">
        <LoaderCircle className="h-6 w-6 animate-spin text-amber-500" />
        <p className="mt-3 text-sm text-slate-500">Loading group…</p>
      </section>
    );
  }

  const isMember = Boolean(group.membership) || isAdmin;
  const iHoldFloor = speakerId === currentUserId;
  // The meeting microphone is open to every member (no rigid floor hand-off); `canSpeak` only
  // marks the moderator/floor holder for the stage badge.
  const canSpeakInMeeting = iHoldFloor || isAdmin;
  // Opening/closing the meeting also tells the chat page whether the leftmost list may return.
  const openMeeting = () => {
    setMeetingOpen(true);
    onMeetingOpenChange?.(true);
  };
  // Closing the panel leaves the call, which must ALSO end the transcription turn cleanly.
  const closeMeeting = () => {
    setMeetingOpen(false);
    setMeetingConnected(false);
    onMeetingOpenChange?.(false);
    if (meetingConnected) void onStop?.();
  };
  const others = members.filter((m) => m.userId !== currentUserId);

  return (
    <section className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col bg-slate-50 md:h-full md:max-h-full lg:flex-row">
      {/* STAGE — clean, unobstructed video. On phones it is the top section (40dvh) and the
          caption board fills the space BELOW it. From `lg` up it takes the remaining width. */}
      {shell.stageVisible && (
        <div className="order-1 flex h-[40dvh] min-h-[220px] shrink-0 flex-col bg-white lg:h-auto lg:min-h-0 lg:min-w-0 lg:flex-1">
          <MeetingPanel
            groupId={group._id}
            groupName={group.name}
            members={members}
            turns={turns}
            hands={orderedHands}
            floorSpeakerId={speakerId}
            hostSpeakerId={hostMember?.userId || null}
            currentUserId={currentUserId}
            readerLanguage={readingLanguage}
            isAdmin={isAdmin}
            canSpeak={canSpeakInMeeting}
            speaking={speaking}
            onStart={onStart}
            onStop={onStop}
            officialMode={officialMode}
            muteAllAt={muteAllAt}
            allowMicsAt={allowMicsAt}
            meetingInfo={meetingInfo}
            onRaiseHand={isMember ? onRaiseHand : undefined}
            onLowerHand={isMember ? onLowerHand : undefined}
            onRemoveHand={isAdmin ? onRemoveHand : undefined}
            onClearHands={isAdmin ? onClearHands : undefined}
            onGrantFloor={isAdmin ? onGrant : undefined}
            onToggleOfficialMode={isAdmin ? onSetOfficialMode : undefined}
            officialBusy={Boolean(busy)}
            onMuteAll={isAdmin ? onMuteAll : undefined}
            muteAllBusy={Boolean(busy)}
            onAllowGuestMics={isAdmin ? onAllowGuestMics : undefined}
            allowMicsBusy={Boolean(busy)}
            onMeetingConnectedChange={setMeetingConnected}
            onClose={closeMeeting}
          />
        </div>
      )}

      {/* RIGHT RAIL — while a show is open it is the Live Translation Caption Board (with the
          reading-language pill) at FULL height; the chat is not rendered. `w-80` / `xl:w-96` /
          `2xl:420px` on desktop; on phones it stacks under the stage. */}
      <div
        className={`order-2 flex min-h-0 min-w-0 flex-1 flex-col bg-slate-50 ${
          shell.meetingOpen
            ? "lg:w-80 lg:flex-none lg:border-l lg:border-slate-200 xl:w-96 2xl:w-[420px]"
            : ""
        }`}
      >
      <header className="flex shrink-0 items-center gap-1.5 border-b border-slate-200 bg-white px-1.5 py-1.5 pt-[max(0.375rem,env(safe-area-inset-top))] sm:px-4 sm:py-2">
        <button
          type="button"
          onClick={onClose}
          aria-label="Back to group list"
          className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          <ChevronLeft className="h-6 w-6" />
        </button>
        <MemberAvatar name={group.name} photoURL={group.imageUrl} size={36} />
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-bold text-slate-900">{group.name}</h2>
          <p className="flex items-center gap-1 text-[11px] text-slate-400">
            <span className="truncate">
              {group.memberCount} member{group.memberCount === 1 ? "" : "s"}
              {me ? ` • you are ${me.role === "groupAdmin" ? "an admin" : "a member"}` : isAdmin ? " • system admin" : ""}
            </span>
            {languageBusy && (
              <LoaderCircle
                className="h-3 w-3 shrink-0 animate-spin text-amber-500"
                aria-hidden="true"
              />
            )}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setPanel("details")}
          aria-label="Group details and members"
          className="flex h-11 w-11 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          <Users className="h-5 w-5" />
        </button>
        {(connectionStatus !== "connected" || recovered > 0) && (
          <span
            role="status"
            aria-live="polite"
            className={`hidden shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold sm:inline ${
              connectionStatus === "connected" ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700"
            }`}
          >
            {connectionStatus === "connected" ? `Recovered ${recovered}` : connectionLabel(connectionStatus)}
          </span>
        )}
        {/* VIDEO MEETING — only the default Global Dialogue group has meetings
            (`group.meetingEnabled`, derived server-side from the canonical default). */}
        {meetingEnabled && (
          <button
            type="button"
            onClick={() => (meetingOpen ? closeMeeting() : openMeeting())}
            aria-pressed={meetingOpen}
            aria-label={meetingOpen ? "Close video meeting" : "Open video meeting"}
            title={meetingInfo?.status === "live" ? "Virtual Show is live — click to join" : "Video meeting"}
            className={`relative flex h-11 w-11 items-center justify-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
              meetingOpen
                ? "bg-amber-100 text-amber-700"
                : meetingInfo?.status === "live"
                ? "bg-rose-50 text-rose-600 hover:bg-rose-100"
                : "text-slate-600 hover:bg-slate-100"
            }`}
          >
            <Video className="h-5 w-5" />
            {(meetingOpen || meetingInfo?.status === "live") && (
              <span
                className={`absolute right-1.5 top-1.5 h-2.5 w-2.5 rounded-full ${
                  meetingOpen ? "bg-emerald-500" : "animate-pulse bg-rose-500"
                }`}
              />
            )}
          </button>
        )}
        <button
          type="button"
          onClick={() => setPanel("more")}
          aria-label="More options"
          className="flex h-11 w-11 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          <Ellipsis className="h-5 w-5" />
        </button>
      </header>

      {meetingEnabled && !meetingOpen && meetingInfo?.status === "live" && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-amber-200 bg-gradient-to-r from-amber-50 via-rose-50/60 to-amber-50 px-3 py-2 sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-rose-100 text-rose-600">
              <Radio className="h-3.5 w-3.5 animate-pulse" aria-hidden="true" />
            </span>
            <p className="truncate text-xs font-semibold text-slate-800">
              Virtual Show is live
              {Array.isArray(meetingInfo?.participants) && meetingInfo.participants.length > 0
                ? ` · ${meetingInfo.participants.length} participant${
                    meetingInfo.participants.length === 1 ? "" : "s"
                  } in call`
                : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={openMeeting}
            className="flex shrink-0 items-center gap-1.5 rounded-xl bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            <Video className="h-3.5 w-3.5" aria-hidden="true" />
            Join Show
          </button>
        </div>
      )}

      {languageNotice && (
        <p
          role="status"
          aria-live="polite"
          className="shrink-0 border-b border-slate-200 bg-amber-50/70 px-3 py-1 text-center text-[11px] font-medium text-amber-700 sm:px-6"
        >
          {languageNotice}
        </p>
      )}

      {/* LIVE TRANSLATION CAPTION BOARD — the ONLY reading surface while a show is open. It takes
          the FULL remaining height of the right rail (desktop) and the full remaining space under
          the stage (mobile): `flex-1 min-h-0`, never a capped strip. */}
      {shell.captionBoardExpanded && (
        <CaptionBoard
          turns={turns}
          members={members}
          currentUserId={currentUserId}
          readerLanguage={readingLanguage}
          officialMode={officialMode}
          groupName={group.name}
          className="min-h-0 flex-1"
        />
      )}

      {error && (
        <p className="mx-auto mt-2 max-w-3xl shrink-0 px-4 text-center text-xs text-rose-600" role="alert">
          {error}
        </p>
      )}


      {/* TEXT CHAT — rendered ONLY when the call is closed. While a show is open the rail is the
          Virtual Show + Caption Board alone: no timeline, no composer, no mobile keyboard. */}
      {shell.chatVisible && (
      <div ref={scrollRef} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {turns.length === 0 && <p className="py-10 text-center text-sm text-slate-400">No messages yet.</p>}
          {turns.map((turn) => {
            const isDeleted = isDeletedMessage(turn);
            // A deleted turn has no content left to read; the placeholder replaces it.
            const view = isDeleted
              ? { text: "", showing: "source", stale: false }
              : readerText(turn, readingLanguage);
            const who = members.find((m) => m.userId === turn.speakerId);
            const mine = turn.speakerId === currentUserId;
            const kind = turn.kind || "voice";
            const isText = kind === "text";
            const isImage = kind === "image";
            // Editing is TEXT ONLY and AUTHOR ONLY; deleting is allowed for the author and
            // for a moderator. Both are re-checked on the server.
            const canEdit = mine && isText && !isDeleted;
            const canDelete = !isDeleted && (mine || isAdmin);
            const isDeletingThis =
              Boolean(deletingMessageId) && String(deletingMessageId) === String(turn.turnId);
            const isEditingThis =
              editing?.turnId != null && String(editing.turnId) === String(turn.turnId);
            return (
              <div key={turn._id || turn.turnId} className={`flex gap-2 ${mine ? "flex-row-reverse" : ""}`}>
                <MemberAvatar name={who?.displayName || "?"} photoURL={who?.photoURL} size={28} />
                <div
                  className={`min-w-0 max-w-[85%] rounded-2xl border p-3 ${
                    mine ? "border-amber-200 bg-amber-50" : "border-slate-200 bg-white"
                  }`}
                >
                  <div className="mb-1 flex flex-wrap items-center gap-2 text-[10px] text-slate-400">
                    <span className="font-semibold text-slate-600">{mine ? "You" : who?.displayName || "Member"}</span>
                    <span>{fmtTime(turn.updatedAt || turn.createdAt)}</span>
                    {/* The state badge only means something for a SPOKEN turn: a typed
                        message is final the moment it is posted. */}
                    {kind === "voice" && (
                      <span
                        className={`rounded px-1 font-semibold ${
                          turn.state === "final" ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-600"
                        }`}
                      >
                        {turn.state === "final" ? "Final" : "Live"}
                      </span>
                    )}
                    {isImage && (
                      <span className="rounded bg-slate-100 px-1 font-semibold text-slate-600">Photo</span>
                    )}
                    {turn.editedAt ? <span className="italic">edited</span> : null}
                    {!isDeleted && view.showing === "source" ? <span>• original</span> : null}
                    {!isDeleted && view.stale ? <span>• may be outdated</span> : null}
                  </div>
                  {isDeleted ? (
                    <div className="flex items-center gap-2">
                      <Ban className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                      <p className="text-sm italic text-slate-400">{DELETED_MESSAGE_PLACEHOLDER}</p>
                    </div>
                  ) : isEditingThis ? (
                    <div className="min-w-[14rem]">
                      <textarea
                        value={editing.text}
                        onChange={(event) =>
                          setEditing((current) => (current ? { ...current, text: event.target.value } : current))
                        }
                        rows={3}
                        autoFocus
                        aria-label="Edit message"
                        className="w-full resize-y rounded-lg border border-amber-300 bg-white px-2 py-1.5 text-sm text-slate-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                      />
                      {editError && (
                        <p className="mt-1 text-[11px] text-rose-600" role="alert">
                          {editError}
                        </p>
                      )}
                      <div className="mt-1.5 flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={cancelEdit}
                          disabled={editBusy}
                          aria-label="Cancel editing"
                          className="flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-50"
                        >
                          <X className="h-3.5 w-3.5" /> Cancel
                        </button>
                        <button
                          type="button"
                          onClick={saveEdit}
                          disabled={editBusy || !String(editing.text || "").trim()}
                          className="flex items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {editBusy && <LoaderCircle className="h-3.5 w-3.5 animate-spin" />}
                          Save
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      {isImage && <MessageImage message={turn} />}
                      {!isImage && (
                        <p className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-800">
                          {view.text || "…"}
                        </p>
                      )}
                    </>
                  )}

                  {(canEdit || canDelete) && !isEditingThis && (
                    <div className="mt-1 flex items-center justify-end gap-1 text-[10px] text-slate-400">
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => startEdit(turn)}
                          aria-label="Edit message"
                          title="Edit message"
                          className="rounded p-0.5 opacity-70 transition hover:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      )}
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => setConfirm({ kind: "delete", turnId: turn.turnId })}
                          disabled={isDeletingThis}
                          aria-label="Delete message"
                          title="Delete message"
                          className="rounded p-0.5 opacity-70 transition hover:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {isDeletingThis ? (
                            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="h-3.5 w-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>
      </div>
      )}

      {shell.chatVisible && !atBottom && newUpdates > 0 && (
        <button
          type="button"
          onClick={jumpToLatest}
          className="mx-auto mb-1 flex items-center gap-1 rounded-full bg-slate-900/85 px-3 py-1.5 text-xs font-semibold text-white shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          {newUpdates} new update{newUpdates === 1 ? "" : "s"}
          <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}

      {/* Bottom bar — the text composer exists ONLY when the call is closed, so a live show can
          never surface a chat send bar (or a phone keyboard). */}
      {shell.composerVisible && (
      <footer className="border-t border-slate-200 bg-white px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-6">
        {isMember && (
          <GroupComposer
            sending={sendingMessage}
            onSendText={onSendMessage}
            onSendImage={onSendMessageImage}
          />
        )}
        <div className="mx-auto flex max-w-3xl items-center gap-2">
          <button
            type="button"
            onClick={() => setPanel("more")}
            aria-label="More options"
            className="ml-auto flex h-11 w-11 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            <Ellipsis className="h-5 w-5" />
          </button>
        </div>
      </footer>
      )}
      </div>


      {/* Details drawer: participants + rules */}
      <Drawer open={panel === "details"} onClose={() => setPanel(null)} title="Details">
        <div className="mb-4">
          <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-400">Rules</p>
          <p className="whitespace-pre-wrap rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-slate-700">
            {group.rules || "No rules provided."}
          </p>
        </div>
        <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          Participants ({members.length})
        </p>
        <ul className="space-y-1">
          {members.map((m) => (
            <li key={m.userId} className="flex items-center gap-2 rounded-xl px-2 py-2 hover:bg-slate-50">
              <MemberAvatar name={m.displayName} photoURL={m.photoURL} size={32} />
              <span className="min-w-0 flex-1 truncate text-sm text-slate-800">
                {m.displayName}
                {m.userId === currentUserId ? " (you)" : ""}
              </span>
              {m.role === "groupAdmin" && (
                <span className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-600">admin</span>
              )}
            </li>
          ))}
        </ul>
      </Drawer>

      {/* More menu */}
      <Drawer open={panel === "more"} onClose={() => setPanel(null)} title="More">
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => setPanel("details")}
            className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm font-semibold text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            <Users className="h-5 w-5 text-slate-400" /> Participants & rules
          </button>
          {isAdmin && (
            <button
              type="button"
              onClick={() => setPanel("manage")}
              className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm font-semibold text-slate-700 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
            >
              <Settings className="h-5 w-5 text-slate-400" /> Manage group
            </button>
          )}
          {isMember && (
            <button
              type="button"
              onClick={() => setConfirm({ kind: "leave" })}
              className="flex min-h-11 items-center gap-3 rounded-xl px-3 text-sm font-semibold text-rose-600 hover:bg-rose-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
            >
              <UserMinus className="h-5 w-5" /> Leave group
            </button>
          )}
        </div>
      </Drawer>


      {/* Manage drawer: hand queue + join requests + admin management */}
      <Drawer open={panel === "manage"} onClose={() => setPanel(null)} title="Manage group">
        {!isAdmin ? (
          <p className="text-sm text-slate-500">Only administrators can manage this group.</p>
        ) : (
          <div className="space-y-5">
            <div>
              <div className="mb-2 flex items-center justify-between gap-2">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Hand queue</p>
                {orderedHands.length > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={onClearHands}
                    className="rounded-lg border border-slate-200 px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-40"
                  >
                    Clear queue
                  </button>
                )}
              </div>
              {orderedHands.length === 0 && <p className="text-xs text-slate-400">No raised hands.</p>}
              <ul className="space-y-1">
                {orderedHands.map((h, index) => (
                  <li key={h.userId} className="flex items-center gap-2 rounded-xl border border-slate-200 px-2 py-2">
                    <span className="w-5 text-center text-[11px] text-slate-400">{index + 1}</span>
                    <MemberAvatar name={h.displayName} photoURL={h.photoURL} size={28} />
                    <span className="min-w-0 flex-1 truncate text-sm text-slate-800">{h.displayName}</span>
                    <button
                      type="button"
                      disabled={busy || Boolean(speakerId)}
                      onClick={() => onGrant(h.userId)}
                      className="rounded-lg bg-amber-500 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-40"
                    >
                      Give floor
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onRemoveHand(h.userId)}
                      aria-label={`Remove ${h.displayName} from the speaker queue`}
                      title="Remove from queue"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-rose-50 hover:text-rose-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-40"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
              {floor.turnId != null && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={onEnd}
                    className="min-h-11 rounded-xl border border-slate-200 px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-50"
                  >
                    End current turn
                  </button>
                </div>
              )}
            </div>

            <div>
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Turn time limit
              </p>
              <div className="flex items-center gap-2">
                <Timer className="h-4 w-4 shrink-0 text-slate-400" aria-hidden="true" />
                <select
                  value={storedLimit}
                  onChange={(event) => onSetTurnLimit(Number(event.target.value))}
                  disabled={busy}
                  aria-label="Maximum duration of a speaking turn"
                  className="min-h-11 flex-1 rounded-xl border border-slate-200 bg-white px-2 text-sm text-slate-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-50"
                >
                  {limitChoices.map((ms) => (
                    <option key={ms} value={ms}>
                      {turnLimitLabel(ms)}
                    </option>
                  ))}
                </select>
              </div>
              <p className="mt-1 text-[11px] text-slate-400">
                {storedLimit > 0
                  ? "An over-time turn is finalized automatically and the floor is released. A new limit applies from the next turn."
                  : "No limit: a speaker keeps the floor until they stop or a moderator ends the turn."}
              </p>
            </div>

            <div>
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Join requests ({joinRequests.length})
              </p>
              {joinRequests.length === 0 && <p className="text-xs text-slate-400">No pending requests.</p>}
              <ul className="space-y-1">
                {joinRequests.map((req) => (
                  <li key={req._id} className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-2 py-2">
                    <MemberAvatar name={req.displayName} photoURL={req.photoURL} size={28} />
                    <span className="min-w-0 flex-1 truncate text-sm text-slate-800">{req.displayName}</span>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onDecide(req._id, true)}
                      className="min-h-9 rounded-lg bg-emerald-600 px-3 text-[11px] font-semibold text-white hover:bg-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:opacity-50"
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onDecide(req._id, false)}
                      className="min-h-9 rounded-lg border border-rose-300 px-3 text-[11px] font-semibold text-rose-600 hover:bg-rose-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-50"
                    >
                      Reject
                    </button>
                  </li>
                ))}
              </ul>
            </div>


            <div>
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-slate-400">Members</p>
              <ul className="space-y-1">
                {others.map((m) => (
                  <li key={m.userId} className="flex items-center gap-2 rounded-xl border border-slate-200 px-2 py-2">
                    <MemberAvatar name={m.displayName} photoURL={m.photoURL} size={28} />
                    <span className="min-w-0 flex-1 truncate text-sm text-slate-800">{m.displayName}</span>
                    <button
                      type="button"
                      disabled={busy || Boolean(speakerId)}
                      onClick={() => onGrant(m.userId)}
                      aria-label={`Give floor to ${m.displayName}`}
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-amber-600 hover:bg-amber-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-40"
                    >
                      <Mic className="h-4 w-4" />
                    </button>
                    {floor.turnId != null && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onTransfer(m.userId)}
                        aria-label={`Transfer floor to ${m.displayName}`}
                        className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-40"
                      >
                        <MoveRight className="h-4 w-4" />
                      </button>
                    )}
                    {isSystemAdmin && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onAssignAdmin(m.userId, m.role !== "groupAdmin")}
                        aria-label={`${m.role === "groupAdmin" ? "Revoke" : "Grant"} group-admin for ${m.displayName}`}
                        className="rounded-lg px-2 text-[10px] font-semibold text-indigo-600 hover:bg-indigo-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300 disabled:opacity-40"
                      >
                        {m.role === "groupAdmin" ? "Revoke admin" : "Make admin"}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setConfirm({ kind: "remove", userId: m.userId, name: m.displayName })}
                      aria-label={`Remove ${m.displayName}`}
                      className="flex h-9 w-9 items-center justify-center rounded-lg text-rose-500 hover:bg-rose-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-40"
                    >
                      <UserMinus className="h-4 w-4" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        )}
      </Drawer>

      {/* Confirm sheet for destructive actions */}
      <Drawer open={Boolean(confirm)} onClose={() => setConfirm(null)} title="Please confirm">
        <p className="text-sm text-slate-700">
          {confirm?.kind === "remove"
            ? `Remove ${confirm?.name} from this group?`
            : confirm?.kind === "delete"
            ? `Delete this message? Everyone will see "${DELETED_MESSAGE_PLACEHOLDER}" in its place. This cannot be undone.`
            : "Leave this group? You can request to join again later."}
        </p>
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={() => setConfirm(null)}
            className="min-h-11 flex-1 rounded-xl border border-slate-200 px-3 text-sm font-semibold text-slate-700 hover:bg-slate-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (confirm?.kind === "remove") onRemove(confirm.userId);
              else if (confirm?.kind === "delete") confirmDeleteMessage(confirm.turnId);
              else onLeave();
              setConfirm(null);
            }}
            className="min-h-11 flex-1 rounded-xl bg-rose-600 px-3 text-sm font-semibold text-white hover:bg-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-50"
          >
            {confirm?.kind === "remove" ? "Remove" : confirm?.kind === "delete" ? "Delete" : "Leave"}
          </button>
        </div>
      </Drawer>
    </section>
  );
};

export default GroupWindow;

