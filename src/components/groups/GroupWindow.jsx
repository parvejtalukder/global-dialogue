"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  Ellipsis,
  LoaderCircle,
  Mic,
  MicOff,
  MoveRight,
  Settings,
  Square,
  Timer,
  UserMinus,
  Users,
  X,
} from "lucide-react";
import Drawer from "./Drawer";
import { readerText } from "@/lib/client/groupReducer";
import { TURN_LIMIT_CHOICES_MS, turnCountdown, turnLimitLabel } from "@/lib/client/groupTimer";
import { connectionLabel } from "@/lib/client/realtimeSocket";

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

const statusLabel = {
  idle: "",
  waiting: "Permission granted — waiting to start",
  recording: "Speaking…",
  finalizing: "Finalizing…",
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
  speakerStatus,
  speaking,
  busy,
  error,
  onClose,
  onLeave,
  onRaise,
  onLower,
  onStart,
  onStop,
  onGrant,
  onEnd,
  onTransfer,
  onRemove,
  onAssignAdmin,
  onDecide,
  onRemoveHand,
  onClearHands,
  onSetTurnLimit,
  isSystemAdmin,
  connectionStatus = "connected",
  recovered = 0,
}) => {
  const [panel, setPanel] = useState(null); // null | "more" | "details" | "manage"
  const [confirm, setConfirm] = useState(null); // { kind: "leave" } | { kind: "remove", userId, name }
  const [atBottom, setAtBottom] = useState(true);
  const [newUpdates, setNewUpdates] = useState(0);
  const scrollRef = useRef(null);
  const bottomRef = useRef(null);

  const group = detail?.group;
  const members = useMemo(() => detail?.members || [], [detail]);
  const hands = useMemo(() => detail?.hands || [], [detail]);
  const floor = useMemo(() => detail?.floor || { state: "idle", speakerId: null, turnId: null }, [detail]);
  const me = members.find((m) => m.userId === currentUserId);
  const myHand = hands.some((h) => h.userId === currentUserId);
  const speakerId = floor.speakerId;
  const speaker = members.find((m) => m.userId === speakerId);
  const orderedHands = useMemo(() => [...hands].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)), [hands]);

  // What THIS member reads the room in. Locked to the saved profile language by the
  // hook — the room has no language selector — so the transcript simply renders in it.
  // `|| "en"` only covers the first paint before the hook has a group open.
  const readingLanguage = readerLanguage || "en";

  // Live countdown for the per-turn duration cap. The server owns the absolute
  // deadline; this timer only re-renders it. It runs ONLY while a recording turn
  // has a deadline, so a room with the cap off never ticks.
  const turnDeadline = floor?.turnDeadlineAt || null;
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!turnDeadline) return undefined;
    /* eslint-disable react-hooks/set-state-in-effect -- resync when a new deadline appears, then tick */
    setNowMs(Date.now());
    /* eslint-enable react-hooks/set-state-in-effect */
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [turnDeadline]);
  const countdown = useMemo(() => turnCountdown({ floor, nowMs }), [floor, nowMs]);

  // Values for the moderator's cap selector: the standard choices plus whatever a
  // custom value is actually stored (so the select never misrepresents the server).
  const storedLimit = Number(group?.turnLimitMs) || 0;
  const limitChoices = useMemo(
    () => (TURN_LIMIT_CHOICES_MS.includes(storedLimit) ? TURN_LIMIT_CHOICES_MS : [...TURN_LIMIT_CHOICES_MS, storedLimit].sort((a, b) => a - b)),
    [storedLimit]
  );

  // Auto-scroll ONLY near the bottom; otherwise surface a new-updates indicator.
  useEffect(() => {
    /* eslint-disable react-hooks/set-state-in-effect */
    if (atBottom) {
      bottomRef.current?.scrollIntoView({ block: "end" });
      setNewUpdates(0);
    } else {
      setNewUpdates((n) => n + 1);
    }
    /* eslint-enable react-hooks/set-state-in-effect */
  }, [turns, atBottom]);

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
  const others = members.filter((m) => m.userId !== currentUserId);

  return (
    <section className="flex h-dvh min-h-0 min-w-0 flex-1 flex-col bg-slate-50 md:h-full md:max-h-full">
      <header className="flex items-center gap-1.5 border-b border-slate-200 bg-white px-1.5 py-1.5 sm:px-4 sm:py-2">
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
        <button
          type="button"
          onClick={() => setPanel("more")}
          aria-label="More options"
          className="flex h-11 w-11 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          <Ellipsis className="h-5 w-5" />
        </button>
      </header>

      {languageNotice && (
        <p
          role="status"
          aria-live="polite"
          className="border-b border-slate-200 bg-amber-50/70 px-3 py-1 text-center text-[11px] font-medium text-amber-700 sm:px-6"
        >
          {languageNotice}
        </p>
      )}

      {/* Compact current-speaker area */}
      <div className="border-b border-slate-200 bg-white px-3 py-2 sm:px-6">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          {speakerId ? (
            <>
              <MemberAvatar name={speaker?.displayName || "?"} photoURL={speaker?.photoURL} size={40} />
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-slate-800">
                  {speaker?.displayName || "Member"}
                  {speakerId === currentUserId ? " (you)" : ""}
                </p>
                <p className="truncate text-[11px] text-slate-500">
                  {speakerId === currentUserId
                    ? statusLabel[speakerStatus] || "Waiting"
                    : floor.state === "recording"
                    ? "Speaking…"
                    : "Waiting to start"}
                </p>
              </div>
              {floor.state === "recording" && (
                <span className="flex items-center gap-1 text-[11px] font-medium text-rose-600">
                  <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-rose-500" /> live
                </span>
              )}
              {countdown.active && (
                <span
                  role="timer"
                  title="Time left for this turn"
                  className={`flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold tabular-nums ${
                    countdown.expired
                      ? "bg-rose-100 text-rose-700"
                      : countdown.warning
                      ? "bg-amber-100 text-amber-700"
                      : "bg-slate-100 text-slate-600"
                  }`}
                >
                  <Timer className="h-3 w-3" aria-hidden="true" />
                  {countdown.expired ? "Time's up" : countdown.label}
                </span>
              )}
            </>
          ) : (
            <p className="text-sm text-slate-500">No one is speaking.</p>
          )}
        </div>
      </div>

      {error && (
        <p className="mx-auto mt-2 max-w-3xl px-4 text-center text-xs text-rose-600" role="alert">
          {error}
        </p>
      )}


      {/* Conversation */}
      <div ref={scrollRef} onScroll={onScroll} className="relative min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {turns.length === 0 && <p className="py-10 text-center text-sm text-slate-400">No speaking turns yet.</p>}
          {turns.map((turn) => {
            const view = readerText(turn, readingLanguage);
            const who = members.find((m) => m.userId === turn.speakerId);
            const mine = turn.speakerId === currentUserId;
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
                    <span
                      className={`rounded px-1 font-semibold ${
                        turn.state === "final" ? "bg-emerald-50 text-emerald-700" : "bg-rose-50 text-rose-600"
                      }`}
                    >
                      {turn.state === "final" ? "Final" : "Live"}
                    </span>
                    {view.showing === "source" ? <span>• original</span> : null}
                    {view.stale ? <span>• may be outdated</span> : null}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm leading-6 text-slate-800">{view.text || "…"}</p>
                </div>
              </div>
            );
          })}
          <div ref={bottomRef} />
        </div>
      </div>

      {!atBottom && newUpdates > 0 && (
        <button
          type="button"
          onClick={jumpToLatest}
          className="mx-auto mb-1 rounded-full bg-slate-900/85 px-3 py-1.5 text-xs font-semibold text-white shadow focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
        >
          {newUpdates} new update{newUpdates === 1 ? "" : "s"} ↓
        </button>
      )}

      {/* Meet-style bottom bar */}
      <footer className="border-t border-slate-200 bg-white px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:px-6">
        {!speakerId && (myHand || hands.length > 0) && (
          <p className="mx-auto mb-2 max-w-3xl text-center text-[11px] text-slate-500">
            {myHand ? "Your hand is raised — waiting for the floor." : `${hands.length} member(s) waiting to speak.`}
          </p>
        )}
        <div className="mx-auto flex max-w-3xl items-center gap-2">
          {myHand ? (
            <button
              type="button"
              disabled={busy}
              onClick={onLower}
              className="flex min-h-11 items-center gap-2 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-50"
            >
              <MicOff className="h-5 w-5" /> Lower hand
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || iHoldFloor || speakerStatus === "finalizing"}
              onClick={onRaise}
              className="flex min-h-11 items-center gap-2 rounded-xl bg-slate-100 px-4 text-sm font-semibold text-slate-700 hover:bg-slate-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-50"
            >
              <MicOff className="h-5 w-5" /> Raise hand
            </button>
          )}

          {iHoldFloor && !speaking && (
            <button
              type="button"
              disabled={busy || speakerStatus === "finalizing"}
              onClick={onStart}
              className="flex min-h-11 items-center gap-2 rounded-xl bg-emerald-600 px-4 text-sm font-semibold text-white hover:bg-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:opacity-50"
            >
              <Mic className="h-5 w-5" /> Start speaking
            </button>
          )}
          {speaking && (
            <button
              type="button"
              onClick={onStop}
              className="flex min-h-11 items-center gap-2 rounded-xl bg-rose-600 px-4 text-sm font-semibold text-white hover:bg-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
            >
              <Square className="h-5 w-5" /> Stop
            </button>
          )}
          {!iHoldFloor && !speaking && (
            <span className="hidden px-2 text-[11px] text-slate-400 sm:inline">
              {myHand ? "Waiting for your turn" : "One speaker at a time"}
            </span>
          )}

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
              else onLeave();
              setConfirm(null);
            }}
            className="min-h-11 flex-1 rounded-xl bg-rose-600 px-3 text-sm font-semibold text-white hover:bg-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-50"
          >
            {confirm?.kind === "remove" ? "Remove" : "Leave"}
          </button>
        </div>
      </Drawer>
    </section>
  );
};

export default GroupWindow;

