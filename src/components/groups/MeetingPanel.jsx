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
  Captions,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
  Mic,
  MicOff,
  PhoneOff,
  Pin,
  Radio,
  ShieldCheck,
  ShieldOff,
  Users,
  Video,
  VideoOff,
  VolumeX,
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
  meetingStatusLabel,
  officialModeLabel,
  officialModeNotice,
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
  // The room's host (a group admin), used only as a SILENT-ROOM spotlight fallback.
  hostSpeakerId = null,
  currentUserId = "",
  isAdmin = false,
  canSpeak = false,
  // Unified mic: audio publishing + (in Live Show mode) live transcription.
  speaking = false,
  onStart,
  onStop,
  // SHOW MODE: `true` = Live Show (transcribed + translated), `false` = pre-show lobby.
  officialMode = true,
  // Host-driven "mute all guests" stamp (increments on every broadcast).
  muteAllAt = 0,
  // Moderator actions (server re-authorizes each one).
  onToggleOfficialMode,
  officialBusy = false,
  onMuteAll,
  muteAllBusy = false,
  onMeetingConnectedChange,
  onClose,
}) => {
  const meeting = useGroupMeeting({
    groupId,
    enabled: true,
    canSpeak,
    currentUserId,
    floorSpeakerId,
    officialMode,
  });
  const { leave } = meeting;
  const micPlan = resolveUnifiedMic({ participant: true, micOn: meeting.micEnabled, officialMode });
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
        hostSpeakerId,
        currentUserId,
        pinnedId: spotlightId,
        pageSize: bubblePageSize,
        page: bubblePage,
      }),
    [
      participants,
      meeting.activeSpeakerIds,
      floorSpeakerId,
      hostSpeakerId,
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

  // NO CAPTION OVERLAY ON THE STAGE. Live captions live in the right rail's Caption Board
  // (desktop) / below the stage (mobile), so the video is never obstructed.

  // ---- unified mic internals ----------------------------------------------------------
  // Refs mirror the async-visible state so a Socket.IO event arriving mid-toggle can never be
  // read stale (props update the refs on every change).
  const speakingRef = useRef(speaking);
  const startingRef = useRef(false);
  const ownsMicRef = useRef(false);
  const startTimerRef = useRef(null);
  const mountedRef = useRef(true);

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

    // STOP. In Live Show mode the transcript is finalized first; the mic ALWAYS closes.
    if (meeting.micEnabled) {
      try {
        if (officialMode) await Promise.resolve(onStop?.());
      } finally {
        await closeMicNow();
      }
      return;
    }

    // START: publish the microphone.
    startingRef.current = true;
    const published = await meeting.requestMic(true);
    if (!mountedRef.current) {
      if (published) await meeting.requestMic(false); // panel closed mid-flight
      return;
    }
    if (!published) {
      startingRef.current = false; // refused (device/permission) — reported by the hook
      return;
    }
    ownsMicRef.current = true;

    // PRE-SHOW LOBBY: audio only. No recognizer, no turn, no translation cost.
    if (!officialMode) {
      startingRef.current = false;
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
  }, [closeMicNow, meeting, officialMode, onStart, onStop]);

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

  // CONTINUOUS RECONCILIATION — the invariant is ONE mic = ONE switch in LIVE SHOW mode.
  // Whatever happens underneath (the device track ending, an abandoned start), this closes the
  // gap instead of leaving audio live without captions or the reverse. A pre-show lobby has no
  // captions, so the reconciliation does not apply there.
  const liveConnected = meeting.connected;
  const liveMicEnabled = meeting.micEnabled;
  const requestMicState = meeting.requestMic;
  useEffect(() => {
    if (!liveConnected || officialMode === false) return;
    const { closeMic, stopTranscription } = reconcileUnifiedMic({
      micOn: liveMicEnabled,
      speaking,
      starting: startingRef.current,
      ownsMic: ownsMicRef.current,
      officialMode,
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
  }, [officialMode, liveConnected, liveMicEnabled, speaking, requestMicState, onStop]);

  // HOST "MUTE ALL GUESTS": close the local microphone (and its turn) immediately. The server
  // already revoked guest publish permissions at the SFU; this keeps the UI truthful, and the
  // hosts/admins keep their own microphone.
  const liveMuteAllAt = muteAllAt;
  useEffect(() => {
    if (!liveMuteAllAt) return;
    if (isAdmin) return;
    if (speaking) void Promise.resolve(onStop?.());
    void meeting.forceMute();
    // `meeting` is a new object each render; the stamp and the two callbacks are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveMuteAllAt, isAdmin]);

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-white">
      <header className="flex items-center gap-2 border-b border-slate-200 px-2 py-2">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-600">
          <Video className="h-4 w-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-sm font-bold text-slate-900">
            <span className="truncate">Virtual Show</span>
            {meeting.connected && (
              <span className="flex shrink-0 items-center gap-1 rounded-full bg-rose-50 px-1.5 py-0.5 text-[9px] font-bold uppercase text-rose-600">
                <Radio className="h-2.5 w-2.5 animate-pulse" aria-hidden="true" />
                Live
              </span>
            )}
          </p>
          <p className="flex items-center gap-1 truncate text-[11px] text-slate-400">
            <span className="truncate">
              {groupName || "Global Dialogue"} ·{" "}
              {meeting.connected
                ? `${meeting.participantCount} joined`
                : meetingStatusLabel(meeting.status)}
            </span>
            <span className="shrink-0">·</span>
            <span
              className={`flex shrink-0 items-center gap-0.5 font-semibold ${
                officialMode ? "text-emerald-600" : "text-slate-500"
              }`}
            >
              <Captions className="h-3 w-3" aria-hidden="true" />
              {officialMode ? "Translated" : "Lobby"}
            </span>
          </p>
        </div>
        {isAdmin && (
          <button
            type="button"
            onClick={() => void endMeetingForAll()}
            disabled={ending}
            aria-label={confirmEnd ? "Confirm end the show for everyone" : "End the show for everyone"}
            title={confirmEnd ? "Tap again to confirm" : "End for everyone"}
            className={`flex h-9 w-9 items-center justify-center rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 ${
              confirmEnd ? "bg-rose-600 text-white" : "text-slate-500 hover:bg-rose-50 hover:text-rose-600"
            }`}
          >
            {ending ? (
              <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <PhoneOff className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        )}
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
              <h3 className="text-sm font-bold text-slate-900">Join the virtual show</h3>
              <p className="max-w-xs text-xs leading-5 text-slate-500">
                Everyone can watch and listen. Your microphone starts muted and is yours to
                unmute{officialMode ? " - your voice is translated automatically." : "."}
              </p>
              <p
                className={`flex max-w-xs items-start gap-1 rounded-xl px-2.5 py-1.5 text-[11px] leading-4 ${
                  officialMode
                    ? "bg-emerald-50 text-emerald-700"
                    : "bg-amber-50 text-amber-700"
                }`}
              >
                {officialMode ? (
                  <Captions className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                ) : (
                  <ShieldOff className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
                )}
                {officialModeNotice({ officialMode })}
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
          {/* ROOM MODE + LIVE-MIC STATUS. The floor is a moderation spotlight, not a mic lock:
              anyone may unmute, and the host's "Mute all guests" is the moderator tool. */}
          {micLive && (
            <div className="border-b border-emerald-300 bg-emerald-100/80 px-3 py-1.5">
              <p
                className="flex items-center gap-1 text-[11px] font-semibold text-emerald-900"
                role="status"
              >
                <Mic className="h-3 w-3 shrink-0 animate-pulse" />
                {officialMode
                  ? "Live - your voice is being transcribed and translated"
                  : "Live - microphone open (lobby mode, no transcription)"}
              </p>
            </div>
          )}
          {/* Any OTHER hook notice (camera/microphone permission failures, device errors). */}
          {meeting.notice && (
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

          {/* NO CAPTIONS OVER THE VIDEO. The right rail's Caption Board is the single place live
              translations are read, so the stage stays clean and unobstructed. */}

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

          {/* Call controls — the listed show controls on the left, LEAVE separated on the right,
              and the safe-area inset so nothing sits under the home indicator. */}
          <div className="flex shrink-0 flex-wrap items-center gap-2 border-t border-slate-200 px-2 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
            {/* THE UNIFIED MIC: one tap publishes audio; in Live Show mode it also opens the
                translated turn. No floor hand-off is required. */}
            <button
              type="button"
              onClick={() => void toggleUnifiedMic()}
              aria-label={unifiedMicLabel({ micOn: meeting.micEnabled, officialMode })}
              aria-pressed={micOn}
              aria-disabled={!micPlan.canToggle}
              title={unifiedMicLabel({ micOn: meeting.micEnabled, officialMode })}
              className={`flex h-11 items-center gap-2 rounded-xl px-3 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                micOn
                  ? "bg-rose-600 text-white hover:bg-rose-700"
                  : "bg-emerald-600 text-white hover:bg-emerald-700"
              }`}
            >
              {micOn ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}
              <span className="hidden sm:inline">
                {unifiedMicLabel({ micOn: meeting.micEnabled, officialMode })}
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

            {/* ADMIN: Live Show (translated) <-> pre-show lobby (open call, zero provider cost). */}
            {isAdmin && onToggleOfficialMode && (
              <button
                type="button"
                onClick={() => void onToggleOfficialMode(!officialMode)}
                disabled={officialBusy}
                aria-pressed={officialMode}
                title={officialModeLabel({ officialMode })}
                className={`flex h-11 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-60 ${
                  officialMode
                    ? "bg-emerald-50 text-emerald-700 ring-1 ring-emerald-300 hover:bg-emerald-100"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {officialBusy ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : officialMode ? (
                  <ShieldCheck className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <ShieldOff className="h-4 w-4" aria-hidden="true" />
                )}
                <span className="hidden md:inline">{officialModeLabel({ officialMode })}</span>
                <span className="md:hidden">{officialMode ? "ON" : "OFF"}</span>
              </button>
            )}

            {/* ADMIN: one tap mutes every GUEST (the host keeps the microphone). */}
            {isAdmin && onMuteAll && (
              <button
                type="button"
                onClick={() => void onMuteAll()}
                disabled={muteAllBusy}
                title="Mute all guests"
                className="flex h-11 items-center gap-1.5 rounded-xl bg-slate-100 px-3 text-xs font-semibold text-slate-700 hover:bg-rose-50 hover:text-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-60"
              >
                {muteAllBusy ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
                )}
                <span className="hidden md:inline">Mute all</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void leave()}
              className="ml-auto flex min-h-11 items-center gap-2 rounded-xl bg-rose-600 px-4 text-sm font-semibold text-white hover:bg-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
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
