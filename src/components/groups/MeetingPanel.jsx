"use client";

/* eslint-disable react-hooks/refs --
 * This panel is a thin IMPERATIVE bridge to `livekit-client`. It renders the hook's state
 * and forwards the hook's imperative callbacks (`setAudioHost`, `attachCamera`), which are
 * deliberately backed by refs to the live `Room` and to the media elements the SDK attaches
 * into. The compiler rule cannot see through the SDK and therefore treats the whole
 * `meeting` object as ref-tainted, even though EVERY real ref access happens inside an
 * effect or a DOM callback - never during render. Scoped to this file on purpose.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Mic,
  MicOff,
  PhoneOff,
  Pin,
  Users,
  Video,
  VideoOff,
  X,
} from "lucide-react";
import useGroupMeeting from "@/hooks/useGroupMeeting";
import apiFetch from "@/utils/apiFetch";
import {
  MEETING_BUBBLE_PAGE_SIZE,
  MEETING_STATUS,
  UNIFIED_MIC_START_TIMEOUT_MS,
  buildSpotlightLayout,
  isSpeakingParticipant,
  liveCaption,
  meetingStatusLabel,
  participantInitials,
  rankMeetingParticipants,
  reconcileUnifiedMic,
  resolveUnifiedMic,
  unifiedMicLabel,
} from "@/lib/client/meeting";

// Avatar fallback for a tile/roster row.
const PersonAvatar = ({ name, photoURL, size = 48 }) => {
  const [failed, setFailed] = useState(false);
  const showImage = Boolean(photoURL) && !failed;
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-slate-700 text-[11px] font-bold text-white"
      style={{ width: size, height: size }}
    >
      {showImage ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={photoURL} alt="" className="h-full w-full object-cover" onError={() => setFailed(true)} />
      ) : (
        participantInitials(name)
      )}
    </span>
  );
};

// ONE participant tile. The media element is ATTACHED by an effect through the hook's
// imperative `attach` callback: `livekit-client` owns the track, and attaching it into a
// stable host avoids re-creating <video> elements on every render.
const MediaTile = ({
  participant,
  attach,
  revision,
  speaking,
  isFloorHolder,
  isSpotlighted,
  onSpotlight,
}) => {
  const hostRef = useRef(null);
  // Derived, not state: the fallback avatar follows the participant's published camera.
  // Keeping this out of state means the attach effect never calls setState.
  const showFallback = !participant.cameraEnabled;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    const detach = attach?.(participant.identity, host);
    return () => {
      try {
        detach?.();
      } catch {
        // ignore
      }
    };
  }, [attach, participant.identity, revision]);

  return (
    <div
      className={`relative overflow-hidden rounded-xl border-2 bg-slate-900 transition ${
        speaking
          ? "border-amber-400 ring-2 ring-amber-200"
          : isSpotlighted
          ? "border-indigo-400"
          : "border-slate-200"
      }`}
    >
      <div ref={hostRef} className="aspect-video w-full bg-slate-900" />
      {showFallback && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2">
          <PersonAvatar name={participant.name} photoURL={participant.photoURL} size={44} />
          <span className="max-w-[90%] truncate text-[11px] font-semibold text-slate-200">
            {participant.name}
          </span>
        </div>
      )}
      <div className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/75 to-transparent px-1.5 py-1">
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-white">
          {participant.name}
          {participant.isLocal ? " (you)" : ""}
        </span>
        {isFloorHolder && (
          <span className="rounded bg-amber-400 px-1 text-[9px] font-bold uppercase text-amber-950">floor</span>
        )}
        {speaking && (
          <span className="rounded bg-emerald-400 px-1 text-[9px] font-bold uppercase text-emerald-950">
            speaking
          </span>
        )}
        {participant.micEnabled ? (
          <Mic className="h-3 w-3 shrink-0 text-emerald-300" aria-label="Microphone on" />
        ) : (
          <MicOff className="h-3 w-3 shrink-0 text-slate-400" aria-label="Muted" />
        )}
        <button
          type="button"
          onClick={() => onSpotlight?.(isSpotlighted ? null : participant.identity)}
          aria-label={isSpotlighted ? "Remove spotlight" : `Spotlight ${participant.name}`}
          className={`shrink-0 rounded p-0.5 ${isSpotlighted ? "text-indigo-300" : "text-slate-300 hover:text-white"}`}
        >
          <Pin className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
};

// BIG SPOTLIGHT STAGE (Google-Meet style). One participant, large, with a STABLE media host:
// switching speakers re-attaches the new track in place (no remount, no blink) and the frame
// transitions smoothly. `object-contain` keeps faces uncropped on a big stage.
const SpotlightStage = ({
  participant,
  attach,
  revision,
  speaking,
  isFloorHolder,
  isPinned,
  onTogglePin,
}) => {
  const hostRef = useRef(null);
  const identity = participant?.identity ?? "";
  const showFallback = !participant || !participant.cameraEnabled;

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !identity) return undefined;
    const detach = attach?.(identity, host, "h-full w-full object-contain");
    return () => {
      try {
        detach?.();
      } catch {
        // ignore
      }
    };
  }, [attach, identity, revision]);

  return (
    <div
      className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-2xl border-2 bg-slate-900 transition-all duration-300 ease-in-out ${
        speaking
          ? "border-amber-400 shadow-[0_0_0_3px_rgba(251,191,36,0.35)]"
          : isFloorHolder
          ? "border-amber-300/80"
          : "border-slate-700"
      }`}
    >
      <div ref={hostRef} className="absolute inset-0 transition-opacity duration-300 ease-in-out" />

      {showFallback && (
        <div className="animate-in fade-in zoom-in-95 flex flex-col items-center gap-3 duration-300">
          <PersonAvatar name={participant?.name} photoURL={participant?.photoURL} size={88} />
          <p className="max-w-[80%] truncate text-sm font-semibold text-slate-200">
            {participant ? participant.name : "Waiting for participants…"}
          </p>
        </div>
      )}

      {participant && (
        <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-black/80 via-black/25 to-transparent px-3 py-2">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold text-white">
            {participant.name}
            {participant.isLocal ? " (you)" : ""}
          </span>
          {isFloorHolder && (
            <span className="rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-bold uppercase text-amber-950">
              floor
            </span>
          )}
          {speaking && (
            <span className="rounded bg-emerald-400 px-1.5 py-0.5 text-[10px] font-bold uppercase text-emerald-950">
              speaking
            </span>
          )}
          {participant.cameraEnabled ? (
            <Video className="h-4 w-4 shrink-0 text-emerald-300" aria-label="Camera on" />
          ) : (
            <VideoOff className="h-4 w-4 shrink-0 text-slate-400" aria-label="Camera off" />
          )}
          <button
            type="button"
            onClick={() => onTogglePin?.(isPinned ? null : participant.identity)}
            aria-label={isPinned ? "Stop pinning this speaker" : "Pin this speaker to the stage"}
            title={isPinned ? "Stop pinning this speaker" : "Pin this speaker to the stage"}
            className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
              isPinned ? "bg-indigo-500/80 text-white" : "text-slate-300 hover:bg-white/10"
            }`}
          >
            <Pin className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
};

const MeetingPanel = ({
  groupId = "",
  groupName = "",
  members = [],
  floorSpeakerId = null,
  currentUserId = "",
  isAdmin = false,
  canSpeak = false,
  // The unified mic drives BOTH LiveKit audio and the group's transcription pipeline, so the
  // panel needs the transcription state and its two controls.
  speaking = false,
  onStart,
  onStop,
  // Live captions: the same `group_turns` the chat renders.
  turns = [],
  readerLanguage = "",
  onMeetingConnectedChange,
  onClose,
}) => {
  const meeting = useGroupMeeting({
    groupId,
    enabled: true,
    canSpeak,
    currentUserId,
    floorSpeakerId,
  });
  const { leave } = meeting;
  const micPlan = resolveUnifiedMic({ canSpeak, micOn: meeting.micEnabled });
  const micOn = Boolean(micPlan.on);
  const micLive = micOn && Boolean(speaking);
  const [bubblePage, setBubblePage] = useState(0);
  const [bubblePageSize, setBubblePageSize] = useState(MEETING_BUBBLE_PAGE_SIZE.desktop);
  const [spotlightId, setSpotlightId] = useState(null);
  const [showRoster, setShowRoster] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState("");

  // Responsive BUBBLE budget: 12 on desktop, 8 (2 rows of 4) on phones. The big spotlight is
  // always exactly one participant, so it never competes with this budget.
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return undefined;
    const query = window.matchMedia("(min-width: 1024px)");
    const apply = () =>
      setBubblePageSize(
        query.matches ? MEETING_BUBBLE_PAGE_SIZE.desktop : MEETING_BUBBLE_PAGE_SIZE.mobile
      );
    apply();
    query.addEventListener?.("change", apply);
    return () => query.removeEventListener?.("change", apply);
  }, []);

  // SFU metadata is display data; the group roster is the fallback for a thin tile.
  const memberById = useMemo(
    () => new Map((members || []).map((member) => [String(member.userId), member])),
    [members]
  );
  const participants = useMemo(
    () =>
      (meeting.participants || []).map((participant) => {
        const member = memberById.get(participant.identity);
        return {
          ...participant,
          name: participant.name || member?.displayName || "Member",
          photoURL: participant.photoURL || member?.photoURL || null,
        };
      }),
    [meeting.participants, memberById]
  );

  // THE STAGE: one spotlight + a paginated strip of every OTHER participant (nobody twice).
  const stage = useMemo(
    () =>
      buildSpotlightLayout({
        participants,
        activeSpeakerIds: meeting.activeSpeakerIds,
        floorSpeakerId,
        currentUserId,
        pinnedId: spotlightId,
        pageSize: bubblePageSize,
        page: bubblePage,
      }),
    [
      participants,
      meeting.activeSpeakerIds,
      floorSpeakerId,
      currentUserId,
      spotlightId,
      bubblePageSize,
      bubblePage,
    ]
  );

  // `buildSpotlightLayout` clamps the page internally; the handlers clamp the state too, so no
  // effect has to re-synchronise it (and no render cascade happens).
  const goToBubblePage = useCallback((offset) => {
    setBubblePage((current) => Math.max(0, current + offset));
  }, []);

  const roster = useMemo(
    () =>
      rankMeetingParticipants({
        participants,
        floorSpeakerId,
        currentUserId,
        focusIdentity: spotlightId,
      }),
    [participants, floorSpeakerId, currentUserId, spotlightId]
  );

  // Moderator: close the call for EVERYONE (the server deletes the SFU room).
  const endMeetingForAll = useCallback(async () => {
    if (!confirmEnd) {
      setConfirmEnd(true);
      return;
    }
    setEnding(true);
    setEndError("");
    try {
      await apiFetch(`/groups/${encodeURIComponent(groupId)}/meeting/end`, { method: "POST" });
      setConfirmEnd(false);
      await leave();
    } catch (err) {
      setEndError(err?.message || "Could not end the meeting.");
    } finally {
      setEnding(false);
    }
  }, [confirmEnd, groupId, leave]);

  // LIVE CAPTIONS: the floor holder's newest recording turn, translated when available.
  // The chat renders the same turn; this mirrors it next to the video.
  const caption = useMemo(
    () => liveCaption({ turns, readerLanguage, floorSpeakerId }),
    [turns, readerLanguage, floorSpeakerId]
  );
  const captionSpeaker = useMemo(() => {
    if (!caption) return "";
    const found = participants.find((participant) => participant.identity === caption.speakerId);
    return found?.name || "Speaker";
  }, [caption, participants]);

  // ---- unified mic internals ----------------------------------------------------------
  // Refs mirror the async-visible state so a Socket.IO `groupFloor` arriving mid-toggle can
  // never be read stale (props update the refs on every change).
  const canSpeakRef = useRef(canSpeak);
  const speakingRef = useRef(speaking);
  const startingRef = useRef(false);
  const ownsMicRef = useRef(false);
  const startTimerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    canSpeakRef.current = canSpeak;
  }, [canSpeak]);

  useEffect(() => {
    speakingRef.current = speaking;
    if (speaking) {
      // A transcript is running: the start sequence completed, cancel its watchdog.
      startingRef.current = false;
      if (startTimerRef.current) {
        clearTimeout(startTimerRef.current);
        startTimerRef.current = null;
      }
    }
  }, [speaking]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (startTimerRef.current) {
        clearTimeout(startTimerRef.current);
        startTimerRef.current = null;
      }
    };
  }, []);

  // Close the mic and drop the "starting" marker — the single rollback primitive.
  const closeMicNow = useCallback(async () => {
    startingRef.current = false;
    if (startTimerRef.current) {
      clearTimeout(startTimerRef.current);
      startTimerRef.current = null;
    }
    await meeting.requestMic(false);
  }, [meeting]);

  // THE ONE UNIFIED MIC: LiveKit audio publishing and live transcription start/stop TOGETHER.
  const toggleUnifiedMic = useCallback(async () => {
    if (!meeting.connected) return;

    // STOP TOGETHER: finalize the transcript first, but ALWAYS close the mic afterwards.
    if (meeting.micEnabled) {
      try {
        await Promise.resolve(onStop?.());
      } finally {
        await closeMicNow();
      }
      return;
    }

    // START TOGETHER. `starting` is raised BEFORE the publish so the reconciler cannot treat
    // the (micOn && !speaking) window as an abandoned start.
    startingRef.current = true;
    const published = await meeting.requestMic(true);
    if (!mountedRef.current) {
      if (published) await meeting.requestMic(false); // panel closed mid-flight
      return;
    }
    if (!published) {
      startingRef.current = false; // refused (no floor) — requestMic already reported why
      return;
    }
    ownsMicRef.current = true;

    // The floor can be released while the publish is in flight (async `groupFloor`).
    if (!canSpeakRef.current) {
      await closeMicNow();
      return;
    }

    // Watchdog: SpeechRecognition can fail to start SILENTLY (unsupported browser, busy audio
    // device, denied permission). If no transcript is running shortly after the audio went
    // live, close the mic so the two halves can never diverge.
    if (startTimerRef.current) clearTimeout(startTimerRef.current);
    startTimerRef.current = setTimeout(() => {
      startTimerRef.current = null;
      if (!mountedRef.current || speakingRef.current) return;
      startingRef.current = false;
      void meeting.requestMic(false);
    }, UNIFIED_MIC_START_TIMEOUT_MS);

    try {
      await Promise.resolve(onStart?.());
    } catch {
      await closeMicNow(); // transcription threw: never leave audio live without captions
      return;
    }
    if (!mountedRef.current) return;

    // The floor may ALSO have been released while the recognizer was starting.
    if (!canSpeakRef.current) {
      try {
        await Promise.resolve(onStop?.());
      } finally {
        await closeMicNow();
      }
    }
  }, [closeMicNow, meeting, onStart, onStop]);

  // Tell the group footer that the meeting owns the mic, so it retires its duplicate button.
  useEffect(() => {
    onMeetingConnectedChange?.(meeting.connected);
  }, [onMeetingConnectedChange, meeting.connected]);

  // LEAVING THE CALL stops transcription so the floor turn is finalized cleanly, and the panel
  // stops claiming the mic.
  const prevConnectedRef = useRef(false);
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = meeting.connected;
    if (!meeting.connected) ownsMicRef.current = false;
    if (wasConnected && !meeting.connected && speaking) {
      void Promise.resolve(onStop?.());
    }
  }, [meeting.connected, speaking, onStop]);

  // CONTINUOUS RECONCILIATION — the invariant is ONE mic = ONE switch. Whatever happens
  // underneath (floor released over Socket.IO, the device track ending, an abandoned start),
  // this closes the gap instead of leaving audio live without captions or the reverse.
  const liveConnected = meeting.connected;
  const liveMicEnabled = meeting.micEnabled;
  const requestMicState = meeting.requestMic;
  useEffect(() => {
    if (!liveConnected) return;
    const { closeMic, stopTranscription } = reconcileUnifiedMic({
      canSpeak,
      micOn: liveMicEnabled,
      speaking,
      starting: startingRef.current,
      ownsMic: ownsMicRef.current,
    });
    if (closeMic) {
      startingRef.current = false;
      if (startTimerRef.current) {
        clearTimeout(startTimerRef.current);
        startTimerRef.current = null;
      }
      void requestMicState(false);
      void Promise.resolve(onStop?.());
    }
    if (stopTranscription) {
      startingRef.current = false;
      void Promise.resolve(onStop?.());
    }
  }, [canSpeak, liveConnected, liveMicEnabled, speaking, requestMicState, onStop]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-white">
      <header className="flex items-center gap-2 border-b border-slate-200 px-2 py-2">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
          <Video className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold text-slate-900">Video meeting</p>
          <p className="truncate text-[11px] text-slate-400">
            {groupName || "Global Dialogue"} ·{" "}
            {meeting.connected
              ? `${meeting.participantCount} joined`
              : meetingStatusLabel(meeting.status)}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setShowRoster((value) => !value)}
          aria-pressed={showRoster}
          aria-label="Show participants"
          className={`flex h-9 w-9 items-center justify-center rounded-lg ${
            showRoster ? "bg-amber-100 text-amber-700" : "text-slate-500 hover:bg-slate-100"
          }`}
        >
          <Users className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close meeting panel"
          className="flex h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100"
        >
          <X className="h-4 w-4" />
        </button>
      </header>

      {/* Remote AUDIO host: every subscribed audio track plays here, so a participant
          outside the visible page window is still heard. */}
      <div ref={meeting.setAudioHost} className="hidden" aria-hidden="true" />

      {!meeting.connected ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-5 text-center">
          {meeting.status === MEETING_STATUS.JOINING ||
          meeting.status === MEETING_STATUS.RECONNECTING ? (
            <>
              <LoaderCircle className="h-6 w-6 animate-spin text-amber-500" />
              <p className="text-sm text-slate-600">{meetingStatusLabel(meeting.status)}</p>
            </>
          ) : (
            <>
              <span className="flex h-14 w-14 items-center justify-center rounded-2xl bg-amber-50 text-amber-600">
                <Video className="h-6 w-6" aria-hidden="true" />
              </span>
              <h3 className="text-sm font-bold text-slate-900">Join the video call</h3>
              <p className="max-w-xs text-xs leading-5 text-slate-500">
                Everyone can watch and listen. Your microphone stays muted until you hold the
                floor.
              </p>
              {meeting.error && (
                <p className="text-xs text-rose-600" role="alert">
                  {meeting.error}
                </p>
              )}
              <button
                type="button"
                onClick={() => void meeting.join()}
                disabled={meeting.status === MEETING_STATUS.JOINING || meeting.supported === false}
                className="flex min-h-11 items-center gap-2 rounded-xl bg-amber-500 px-4 text-sm font-semibold text-white hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                <Video className="h-4 w-4" /> Join meeting
              </button>
              {meeting.supported === false && (
                <p className="text-[10px] text-slate-400">
                  Video meetings are unavailable in this build.
                </p>
              )}
            </>
          )}
        </div>
      ) : (
        <>
          {/* FLOOR + UNIFIED-MIC STATUS. A meeting has exactly ONE mic, and it is
              floor-gated: publishing audio and live transcription are the same switch. */}
          {!canSpeak && (
            <div className="border-b border-amber-200 bg-amber-50/70 px-3 py-1.5">
              <p
                className="flex items-center gap-1 text-[11px] font-medium text-amber-800"
                role="status"
              >
                <MicOff className="h-3 w-3 shrink-0" />
                {micPlan.notice || "Muted — you must hold the floor to speak."}
              </p>
            </div>
          )}
          {canSpeak && !micLive && (
            <div className="border-b border-emerald-200 bg-emerald-50/70 px-3 py-1.5">
              <p className="text-[11px] font-medium text-emerald-800" role="status">
                You hold the floor — unmute to speak to the call, the chat and the translation.
              </p>
            </div>
          )}
          {micLive && (
            <div className="border-b border-emerald-300 bg-emerald-100/80 px-3 py-1.5">
              <p
                className="flex items-center gap-1 text-[11px] font-semibold text-emerald-900"
                role="status"
              >
                <Mic className="h-3 w-3 shrink-0 animate-pulse" />
                You hold the floor — speaking live to the call, chat &amp; translation
              </p>
            </div>
          )}
          {/* Any OTHER hook notice (camera/microphone permission failures, device errors).
              The floor banner above already covers the muted case, so only NEW text shows. */}
          {meeting.notice && meeting.notice !== micPlan.notice && (
            <div className="flex items-start justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-1">
              <p className="text-[11px] text-slate-600" role="alert">
                {meeting.notice}
              </p>
              <button
                type="button"
                onClick={() => meeting.dismissNotice()}
                aria-label="Dismiss notice"
                className="shrink-0 text-[11px] font-semibold text-slate-400 hover:text-slate-600"
              >
                Dismiss
              </button>
            </div>
          )}
          {!meeting.canPlaybackAudio && (
            <button
              type="button"
              onClick={() => void meeting.enableAudioPlayback()}
              className="border-b border-slate-200 bg-slate-900 px-3 py-1.5 text-[11px] font-semibold text-white"
            >
              Tap to enable meeting audio
            </button>
          )}
          {endError && (
            <p className="px-3 py-1 text-[11px] text-rose-600" role="alert">
              {endError}
            </p>
          )}

          {/* LIVE CAPTIONS while the floor holder speaks — same turn the chat renders,
              translated as soon as the live translation lands (no finalize, no refresh). */}
          {caption && (
            <div className="shrink-0 border-b border-slate-200 bg-slate-50 px-3 py-1.5">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                {caption.translated ? "Live translation" : "Live transcript"} · {captionSpeaker}
              </p>
              <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap break-words text-xs leading-5 text-slate-700">
                {caption.text}
              </p>
            </div>
          )}

          {/* BIG SPOTLIGHT + PARTICIPANT BUBBLES (Google-Meet style). */}
          <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
            <SpotlightStage
              participant={stage.spotlight}
              attach={meeting.attachCamera}
              revision={meeting.revision}
              speaking={
                stage.spotlight
                  ? isSpeakingParticipant({
                      identity: stage.spotlight.identity,
                      activeSpeakerIds: meeting.activeSpeakerIds,
                      floorSpeakerId,
                    })
                  : false
              }
              isFloorHolder={String(stage.spotlightId ?? "") === String(floorSpeakerId ?? "")}
              isPinned={
                Boolean(spotlightId) && String(spotlightId) === String(stage.spotlightId ?? "")
              }
              onTogglePin={setSpotlightId}
            />

            {stage.bubbles.length > 0 && (
              <div className="shrink-0">
                {/* Everyone EXCEPT the spotlight, as compact, paginated bubbles. */}
                <div className="grid grid-cols-4 gap-2 lg:grid-cols-6">
                  {stage.bubbles.map((participant) => (
                    <MediaTile
                      key={participant.identity}
                      participant={participant}
                      attach={meeting.attachCamera}
                      revision={meeting.revision}
                      speaking={isSpeakingParticipant({
                        identity: participant.identity,
                        activeSpeakerIds: meeting.activeSpeakerIds,
                        floorSpeakerId,
                      })}
                      isFloorHolder={String(participant.identity) === String(floorSpeakerId ?? "")}
                      isSpotlighted={
                        Boolean(spotlightId) && String(spotlightId) === String(participant.identity)
                      }
                      onSpotlight={setSpotlightId}
                    />
                  ))}
                </div>

                {(stage.pageCount > 1 || stage.hiddenCount > 0) && (
                  <div className="mt-1.5 flex items-center justify-center gap-2 text-[11px] text-slate-500">
                    {stage.pageCount > 1 && (
                      <button
                        type="button"
                        onClick={() => goToBubblePage(-1)}
                        disabled={!stage.hasPrev}
                        aria-label="Previous participants"
                        className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 disabled:opacity-40"
                      >
                        <ChevronLeft className="h-4 w-4" />
                      </button>
                    )}
                    {stage.pageCount > 1 && (
                      <span className="tabular-nums">
                        {stage.page + 1} / {stage.pageCount}
                      </span>
                    )}
                    {stage.pageCount > 1 && (
                      <button
                        type="button"
                        onClick={() => goToBubblePage(1)}
                        disabled={!stage.hasNext}
                        aria-label="More participants"
                        className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 disabled:opacity-40"
                      >
                        <ChevronRight className="h-4 w-4" />
                      </button>
                    )}
                    {stage.pageCount > 1 && (
                      <button
                        type="button"
                        onClick={() => setShowRoster(true)}
                        className="flex items-center gap-1 rounded-full border border-slate-200 px-2 py-0.5 font-semibold text-slate-600 hover:bg-slate-100"
                      >
                        <Users className="h-3.5 w-3.5" /> All
                      </button>
                    )}
                    {stage.pageCount === 1 && stage.hiddenCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowRoster(true)}
                        className="rounded-full border border-slate-200 px-2 py-0.5 font-semibold text-slate-600 hover:bg-slate-100"
                      >
                        +{stage.hiddenCount} more
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
          {/* Joined-participant roster (full list, independent of the tile window). */}
          {showRoster && (
            <div className="max-h-40 shrink-0 overflow-y-auto border-t border-slate-200 px-2 py-1">
              <ul className="space-y-0.5">
                {roster.map((participant) => {
                  const speaking = isSpeakingParticipant({
                    identity: participant.identity,
                    activeSpeakerIds: meeting.activeSpeakerIds,
                    floorSpeakerId,
                  });
                  const isSpotlighted =
                    String(participant.identity) === String(stage.spotlightId ?? "");
                  return (
                    <li key={participant.identity}>
                      <button
                        type="button"
                        onClick={() =>
                          setSpotlightId(isSpotlighted ? null : participant.identity)
                        }
                        className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-slate-50 ${
                          isSpotlighted ? "bg-indigo-50" : ""
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            speaking ? "animate-pulse bg-emerald-500" : "bg-slate-300"
                          }`}
                        />
                        <PersonAvatar
                          name={participant.name}
                          photoURL={participant.photoURL}
                          size={22}
                        />
                        <span className="min-w-0 flex-1 truncate text-xs text-slate-700">
                          {participant.name}
                          {participant.isLocal ? " (you)" : ""}
                        </span>
                        {String(participant.identity) === String(floorSpeakerId ?? "") && (
                          <span className="rounded bg-amber-100 px-1 text-[9px] font-bold uppercase text-amber-700">
                            floor
                          </span>
                        )}
                        {participant.micEnabled ? (
                          <Mic className="h-3 w-3 shrink-0 text-emerald-600" aria-label="Microphone on" />
                        ) : (
                          <MicOff className="h-3 w-3 shrink-0 text-slate-400" aria-label="Muted" />
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Call controls — wraps instead of overflowing on narrow phones, and keeps the
              safe-area inset so the buttons never sit under the home indicator. */}
          <div className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-t border-slate-200 px-2 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
            {/* THE ONE UNIFIED MIC. Floor-gated: a listener's click is refused with a reason,
                and the floor holder's single click starts LiveKit audio AND transcription
                together (and stops both together). */}
            <button
              type="button"
              onClick={() => void toggleUnifiedMic()}
              aria-label={unifiedMicLabel({ canSpeak, micOn: meeting.micEnabled })}
              aria-pressed={micOn}
              aria-disabled={!micPlan.canToggle}
              title={unifiedMicLabel({ canSpeak, micOn: meeting.micEnabled })}
              className={`flex h-11 items-center gap-2 rounded-xl px-3 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                micOn
                  ? "bg-rose-600 text-white hover:bg-rose-700"
                  : canSpeak
                  ? "bg-emerald-600 text-white hover:bg-emerald-700"
                  : "bg-slate-100 text-slate-400"
              }`}
            >
              {micOn ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}
              <span className="hidden sm:inline">
                {unifiedMicLabel({ canSpeak, micOn: meeting.micEnabled })}
              </span>
            </button>

            <button
              type="button"
              onClick={() => void meeting.toggleCamera()}
              aria-label={meeting.cameraEnabled ? "Turn camera off" : "Turn camera on"}
              title={meeting.cameraEnabled ? "Turn camera off" : "Turn camera on"}
              className={`flex h-11 w-11 items-center justify-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                meeting.cameraEnabled
                  ? "bg-slate-800 text-white hover:bg-slate-900"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              }`}
            >
              {meeting.cameraEnabled ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />}
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={() => void endMeetingForAll()}
                disabled={ending}
                className={`flex min-h-11 items-center gap-1 rounded-xl px-3 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-60 ${
                  confirmEnd
                    ? "bg-rose-700 text-white hover:bg-rose-800"
                    : "border border-rose-300 text-rose-600 hover:bg-rose-50"
                }`}
              >
                {ending ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <PhoneOff className="h-3.5 w-3.5 sm:hidden" />
                )}
                <span className="hidden sm:inline">{confirmEnd ? "Confirm end" : "End for all"}</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void leave()}
              className="flex min-h-11 items-center gap-2 rounded-xl bg-rose-600 px-4 text-sm font-semibold text-white hover:bg-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
            >
              <PhoneOff className="h-4 w-4" /> Leave
            </button>
          </div>
        </>
      )}
    </div>
  );
};

export default MeetingPanel;
