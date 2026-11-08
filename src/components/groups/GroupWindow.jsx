"use client";

import { useState } from "react";
import { LoaderCircle, Mic, MicOff, MoveRight, Square, UserMinus, X } from "lucide-react";
import { readerText } from "@/lib/client/groupReducer";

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
        <img
          src={photoURL}
          alt=""
          className="h-full w-full object-cover"
          onError={() => setFailed(true)}
        />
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

const GroupWindow = ({
  detail,
  turns,
  joinRequests,
  isAdmin,
  currentUserId,
  currentLanguage,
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
  isSystemAdmin,
}) => {
  const [showRules, setShowRules] = useState(false);
  const group = detail?.group;
  const members = detail?.members || [];
  const hands = detail?.hands || [];
  const floor = detail?.floor || { state: "idle", speakerId: null, turnId: null };
  const me = members.find((m) => m.userId === currentUserId);
  const myHand = hands.some((h) => h.userId === currentUserId);
  const speakerId = floor.speakerId;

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

  return (
    <section className="flex min-w-0 flex-1 flex-col bg-slate-50">
      <header className="border-b border-slate-200 bg-white px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <button type="button" onClick={onClose} aria-label="Close group" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100">
            <X className="h-5 w-5" />
          </button>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-base font-bold text-slate-900">{group.name}</h2>
            <p className="text-[11px] text-slate-400">
              {group.memberCount} member{group.memberCount === 1 ? "" : "s"}
              {me ? ` • you are ${me.role === "groupAdmin" ? "an admin" : "a member"}` : ""}
            </p>
          </div>
          <button type="button" onClick={() => setShowRules((v) => !v)} className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50">
            {showRules ? "Hide rules" : "Rules"}
          </button>
          {isMember && (
            <button type="button" disabled={busy} onClick={onLeave} className="rounded-lg border border-rose-200 px-2.5 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-50 disabled:opacity-50">
              Leave
            </button>
          )}
        </div>
        {showRules && (
          <div className="mx-auto mt-3 max-w-3xl whitespace-pre-wrap rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-slate-700">
            {group.rules || "No rules provided."}
          </div>
        )}
      </header>

      {/* Speaker area — the streaming indicator only shows when recording. */}
      <div className="border-b border-slate-200 bg-white px-4 py-3 sm:px-6">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          {speakerId ? (
            <>
              <div className="flex h-11 w-11 items-center justify-center rounded-full bg-amber-100 text-sm font-bold text-amber-700">
                {(members.find((m) => m.userId === speakerId)?.displayName || "?").charAt(0)}
              </div>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-slate-800">
                  {members.find((m) => m.userId === speakerId)?.displayName || "Member"}
                </p>
                <p className="text-[11px] text-slate-500">
                  {floor.state === "recording" ? "Speaking" : "Has the floor (waiting to start)"}
                </p>
              </div>
              {floor.state === "recording" && (
                <span className="flex items-center gap-1 text-[11px] font-medium text-rose-600">
                  <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-rose-500" />
                  live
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

      {/* Turns (voice → translated text) */}
      <div className="flex-1 overflow-y-auto px-4 py-4 sm:px-6">
        <div className="mx-auto flex max-w-3xl flex-col gap-3">
          {turns.length === 0 && <p className="py-10 text-center text-sm text-slate-400">No speaking turns yet.</p>}
          {turns.map((turn) => {
            const view = readerText(turn, currentLanguage);
            return (
              <div key={turn._id || turn.turnId} className="rounded-2xl border border-slate-200 bg-white p-3">
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700">
                    {members.find((m) => m.userId === turn.speakerId)?.displayName || "Member"}
                  </span>
                  <span className="text-[10px] text-slate-400">
                    {turn.state === "final" ? "final" : turn.state}
                    {view.showing === "source" ? " • original" : ""}
                    {view.stale ? " • may be outdated" : ""}
                  </span>
                </div>
                <p className="whitespace-pre-wrap break-words text-sm text-slate-800">{view.text || "…"}</p>
              </div>
            );
          })}
        </div>
      </div>


      {/* Controls */}
      <div className="border-t border-slate-200 bg-white p-3 sm:px-6">
        <div className="mx-auto max-w-3xl space-y-3">
          {isAdmin && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Hand queue</span>
              {hands.length === 0 && <span className="text-[11px] text-slate-400">No raised hands</span>}
              {hands.map((h) => (
                <button key={h.userId} type="button" disabled={busy || Boolean(speakerId)} onClick={() => onGrant(h.userId)} className="flex items-center gap-1.5 rounded-lg bg-amber-500 px-2 py-1 text-[11px] font-semibold text-white hover:bg-amber-600 disabled:opacity-40">
                  <MemberAvatar name={h.displayName} photoURL={h.photoURL} size={18} />
                  Give floor to {h.displayName}
                </button>
              ))}
            </div>
          )}

          {isAdmin && (
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
              <span className="text-[11px] text-slate-400">Members:</span>
              {members
                .filter((m) => m.userId !== currentUserId)
                .map((m) => (
                  <span key={m.userId} className="flex items-center gap-1 rounded-lg border border-slate-200 px-2 py-1 text-[11px]">
                    <MemberAvatar name={m.displayName} photoURL={m.photoURL} size={18} />
                    {m.displayName}
                    <button type="button" disabled={busy || Boolean(speakerId)} onClick={() => onGrant(m.userId)} aria-label={`Give floor to ${m.displayName}`} className="text-amber-600 disabled:opacity-40">
                      <Mic className="h-3.5 w-3.5" />
                    </button>
                    {floor.turnId != null && (
                      <button type="button" disabled={busy} onClick={() => onTransfer(m.userId)} aria-label={`Transfer floor to ${m.displayName}`} className="text-slate-500 disabled:opacity-40">
                        <MoveRight className="h-3.5 w-3.5" />
                      </button>
                    )}
                    <button type="button" disabled={busy} onClick={() => onRemove(m.userId)} aria-label={`Remove ${m.displayName}`} className="text-rose-500 disabled:opacity-40">
                      <UserMinus className="h-3.5 w-3.5" />
                    </button>
                    {isSystemAdmin && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => onAssignAdmin(m.userId, m.role !== "groupAdmin")}
                        aria-label={`${m.role === "groupAdmin" ? "Revoke" : "Grant"} group-admin for ${m.displayName}`}
                        className="text-[10px] font-semibold text-indigo-600 disabled:opacity-40"
                      >
                        {m.role === "groupAdmin" ? "Revoke admin" : "Make admin"}
                      </button>
                    )}
                  </span>
                ))}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {!myHand && !iHoldFloor && (
              <button type="button" disabled={busy || speakerStatus === "finalizing"} onClick={onRaise} className="rounded-xl bg-slate-100 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 disabled:opacity-50">
                Raise hand
              </button>
            )}
            {myHand && (
              <button type="button" disabled={busy} onClick={onLower} className="rounded-xl bg-slate-100 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200 disabled:opacity-50">
                Lower hand
              </button>
            )}
            {iHoldFloor && !speaking && (
              <button type="button" disabled={busy || speakerStatus === "finalizing"} onClick={onStart} className="flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50">
                <Mic className="h-4 w-4" /> Start speaking
              </button>
            )}
            {speaking && (
              <button type="button" onClick={onStop} className="flex items-center gap-1.5 rounded-xl bg-rose-600 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-700">
                <Square className="h-4 w-4" /> Stop
              </button>
            )}
            {isAdmin && floor.turnId != null && (
              <button type="button" disabled={busy} onClick={onEnd} className="rounded-xl border border-slate-200 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
                End turn
              </button>
            )}
          </div>

          {speakerStatus === "waiting" && <p className="text-[11px] text-emerald-700">{statusLabel.waiting}</p>}
          {speakerStatus === "recording" && (
            <p className="flex items-center gap-1 text-[11px] text-rose-600">
              <Mic className="h-3.5 w-3.5" /> {statusLabel.recording} your mic is active.
            </p>
          )}
          {speakerStatus === "idle" && !speaking && isMember && (
            <p className="flex items-center gap-1 text-[11px] text-slate-400">
              <MicOff className="h-3.5 w-3.5" /> Your microphone is off.
            </p>
          )}
        </div>
      </div>


      {/* System-admin: join requests */}
      {isAdmin && joinRequests.length > 0 && (
        <div className="border-t border-slate-200 bg-amber-50 px-4 py-3 sm:px-6">
          <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-amber-700">Join requests</p>
          <div className="flex flex-wrap gap-2">
            {joinRequests.map((req) => (
              <span key={req._id} className="flex items-center gap-2 rounded-lg border border-amber-200 bg-white px-2 py-1 text-[11px]">
                {req.displayName}
                <button type="button" disabled={busy} onClick={() => onDecide(req._id, true)} className="font-semibold text-emerald-700 disabled:opacity-50">
                  Approve
                </button>
                <button type="button" disabled={busy} onClick={() => onDecide(req._id, false)} className="font-semibold text-rose-600 disabled:opacity-50">
                  Reject
                </button>
              </span>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};

export default GroupWindow;

