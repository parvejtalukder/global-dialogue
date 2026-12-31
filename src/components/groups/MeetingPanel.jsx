"use client";

/* eslint-disable react-hooks/refs --
 * This panel is a thin IMPERATIVE bridge to `livekit-client`. It renders the hook's state
 * and forwards the hook's imperative callbacks (`setAudioHost`, `attachCamera`,
 * `attachScreenShare`), which are deliberately backed by refs to the live `Room` and to the
 * media elements the SDK attaches into.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  Captions,
  ChevronLeft,
  ChevronRight,
  Clock,
  Hand,
  LayoutGrid,
  LoaderCircle,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  MonitorOff,
  MonitorUp,
  PhoneOff,
  Pin,
  Radio,
  Search,
  ShieldCheck,
  ShieldOff,
  SlidersHorizontal,
  Smile,
  Users,
  Video,
  VideoOff,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from "lucide-react";
import useGroupMeeting from "@/hooks/useGroupMeeting";
import apiFetch from "@/utils/apiFetch";
import { isBrowserSttAvailable, speechUnavailableMessage } from "@/lib/client/voice/sttAdapter";
import {
  MEETING_BUBBLE_PAGE_SIZE,
  MEETING_LAYOUT_MODES,
  MEETING_PAGE_SIZE,
  MEETING_STATUS,
  REACTION_EMOJIS,
  UNIFIED_MIC_START_TIMEOUT_MS,
  buildCaptionFeed,
  buildMeetingWindow,
  buildSpotlightLayout,
  formatMeetingDuration,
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

// Connection quality pill (shown when poor/lost so users understand audio/video hiccups).
const QualityIndicator = ({ quality }) => {
  if (!quality || quality === "unknown" || quality === "excellent") return null;
  if (quality === "good") {
    return <Wifi className="h-3 w-3 shrink-0 text-emerald-300" aria-label="Good connection" />;
  }
  return (
    <span
      className="inline-flex items-center gap-0.5 rounded bg-rose-500/85 px-1 py-0.5 text-[9px] font-bold uppercase text-white"
      title={`Connection quality: ${quality}`}
    >
      <Wifi className="h-2.5 w-2.5" aria-hidden="true" />
      {quality === "lost" ? "Lost" : "Weak"}
    </span>
  );
};

// ONE participant tile (used in both Spotlight bubbles strip and Grid gallery view).
// Keyed on `cameraTrackSid` so unrelated room events never detach/flicker the <video>.
const MediaTile = ({
  participant,
  attachCamera,
  mirrorLocal = true,
  speaking,
  isFloorHolder,
  isSpotlighted,
  handRaised = false,
  latestReaction = null,
  tall = false,
  onSpotlight,
}) => {
  const hostRef = useRef(null);
  const showFallback = !participant.cameraEnabled;
  const mirrorClass = participant.isLocal && mirrorLocal ? " -scale-x-100" : "";
  const trackSid = participant.cameraTrackSid || "";

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !trackSid) return undefined;
    const detach = attachCamera?.(
      participant.identity,
      host,
      `h-full w-full object-cover${mirrorClass}`
    );
    return () => {
      try {
        detach?.();
      } catch {
        // ignore
      }
    };
  }, [attachCamera, participant.identity, trackSid, mirrorClass]);

  return (
    <div
      className={`group relative overflow-hidden rounded-xl border-2 bg-slate-900 transition ${
        speaking
          ? "border-amber-400 ring-2 ring-amber-200/80"
          : isSpotlighted
          ? "border-indigo-400"
          : "border-slate-200/80"
      }`}
    >
      <div ref={hostRef} className={`${tall ? "aspect-video min-h-[120px]" : "aspect-video"} w-full bg-slate-900`} />
      {showFallback && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-gradient-to-b from-slate-800 to-slate-900">
          <PersonAvatar name={participant.name} photoURL={participant.photoURL} size={tall ? 52 : 40} />
          <span className="max-w-[90%] truncate text-[11px] font-semibold text-slate-200">
            {participant.name}
          </span>
        </div>
      )}

      {/* Top badges: Hand Raised + Reaction + Screen Share */}
      <div className="pointer-events-none absolute inset-x-1.5 top-1.5 flex items-start justify-between gap-1">
        <div className="flex items-center gap-1">
          {handRaised && (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-400 px-1.5 py-0.5 text-[9px] font-bold text-amber-950 shadow">
              <Hand className="h-2.5 w-2.5" aria-hidden="true" />
              Hand
            </span>
          )}
          {participant.screenShareEnabled && (
            <span className="inline-flex items-center gap-0.5 rounded-full bg-sky-500 px-1.5 py-0.5 text-[9px] font-bold text-white shadow">
              <MonitorUp className="h-2.5 w-2.5" aria-hidden="true" />
              Presenting
            </span>
          )}
        </div>
        {latestReaction && (
          <span className="animate-bounce rounded-full bg-black/65 px-1.5 py-0.5 text-sm shadow backdrop-blur-sm">
            {latestReaction.emoji}
          </span>
        )}
      </div>

      <div className="absolute inset-x-0 bottom-0 flex items-center gap-1 bg-gradient-to-t from-black/80 via-black/35 to-transparent px-1.5 py-1">
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-white">
          {participant.name}
          {participant.isLocal ? " (you)" : ""}
        </span>
        <QualityIndicator quality={participant.connectionQuality} />
        {isFloorHolder && (
          <span className="rounded bg-amber-400 px-1 text-[9px] font-bold uppercase text-amber-950">
            floor
          </span>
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
          className={`shrink-0 rounded p-0.5 transition ${
            isSpotlighted ? "text-indigo-300" : "text-slate-300 hover:text-white"
          }`}
        >
          <Pin className="h-3 w-3" />
        </button>
      </div>
    </div>
  );
};

// BIG SPOTLIGHT STAGE. Supports camera OR screen share (`screenShareTrackSid`), stable attachment
// (no flicker on unrelated room events), floating reaction overlay, and optional fullscreen CC.
const SpotlightStage = ({
  participant,
  attachCamera,
  attachScreenShare,
  mirrorLocal = true,
  speaking,
  isFloorHolder,
  isPinned,
  handRaised = false,
  reactions = [],
  stageCaption = null,
  onTogglePin,
}) => {
  const hostRef = useRef(null);
  const identity = participant?.identity ?? "";
  const presenting = Boolean(participant?.screenShareEnabled && participant?.screenShareTrackSid);
  const activeTrackSid = presenting
    ? participant?.screenShareTrackSid || ""
    : participant?.cameraTrackSid || "";
  const showFallback = !participant || (!presenting && !participant.cameraEnabled);
  const mirrorClass = !presenting && participant?.isLocal && mirrorLocal ? " -scale-x-100" : "";

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !identity || !activeTrackSid) return undefined;
    const detach = presenting
      ? attachScreenShare?.(identity, host, "h-full w-full object-contain")
      : attachCamera?.(identity, host, `h-full w-full object-contain${mirrorClass}`);
    return () => {
      try {
        detach?.();
      } catch {
        // ignore
      }
    };
  }, [attachCamera, attachScreenShare, identity, activeTrackSid, presenting, mirrorClass]);

  return (
    <div
      className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-2xl border-2 bg-slate-950 transition-all duration-300 ease-in-out ${
        presenting
          ? "border-sky-400 shadow-[0_0_0_3px_rgba(56,189,248,0.28)]"
          : speaking
          ? "border-amber-400 shadow-[0_0_0_3px_rgba(251,191,36,0.35)]"
          : isFloorHolder
          ? "border-amber-300/80"
          : "border-slate-800"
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

      {/* Top status badges */}
      {participant && (
        <div className="pointer-events-none absolute inset-x-3 top-3 flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {presenting && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/90 px-2.5 py-1 text-[11px] font-semibold text-white shadow backdrop-blur-sm">
                <MonitorUp className="h-3.5 w-3.5" aria-hidden="true" />
                Presenting: {participant.name}
              </span>
            )}
            {handRaised && (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-400 px-2.5 py-1 text-[11px] font-bold text-amber-950 shadow">
                <Hand className="h-3.5 w-3.5" aria-hidden="true" />
                Hand raised
              </span>
            )}
          </div>
          <QualityIndicator quality={participant.connectionQuality} />
        </div>
      )}

      {/* Floating emoji reactions */}
      {reactions.length > 0 && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-4 bottom-14 flex items-end justify-end gap-2 overflow-hidden"
        >
          {reactions.map((item, idx) => (
            <div
              key={item.id}
              style={{ marginRight: `${(idx % 4) * 14}px` }}
              className="animate-meeting-reaction flex flex-col items-center gap-0.5"
            >
              <span className="text-3xl drop-shadow-md">{item.emoji}</span>
              <span className="max-w-[90px] truncate rounded-full bg-black/65 px-1.5 py-0.5 text-[10px] font-medium text-white backdrop-blur-sm">
                {item.senderName}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Optional live caption bar (shown ONLY when user toggles CC or enters fullscreen) */}
      {stageCaption && (
        <div className="pointer-events-none absolute inset-x-4 bottom-12 flex justify-center">
          <div className="max-w-xl rounded-xl bg-black/75 px-3.5 py-2 text-center text-xs leading-5 text-white shadow-lg backdrop-blur-md">
            <span className="mr-1.5 font-bold text-amber-300">{stageCaption.speaker}:</span>
            <span>{stageCaption.text}</span>
          </div>
        </div>
      )}

      {participant && (
        <div className="absolute inset-x-0 bottom-0 flex items-center gap-2 bg-gradient-to-t from-black/85 via-black/35 to-transparent px-3 py-2">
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
          {participant.micEnabled ? (
            <Mic className="h-4 w-4 shrink-0 text-emerald-300" aria-label="Microphone on" />
          ) : (
            <MicOff className="h-4 w-4 shrink-0 text-slate-400" aria-label="Muted" />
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
              isPinned ? "bg-indigo-500/85 text-white" : "text-slate-300 hover:bg-white/10"
            }`}
          >
            <Pin className="h-4 w-4" />
          </button>
        </div>
      )}
    </div>
  );
};

// Pre-join camera preview tile (local Green Room). Cleans up its MediaStream on close/join.
const PreJoinPreview = ({ enabled, mirror = true, displayName, photoURL }) => {
  const videoRef = useRef(null);
  const [previewError, setPreviewError] = useState("");

  useEffect(() => {
    if (!enabled) return undefined;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      return undefined;
    }
    const videoEl = videoRef.current;
    let cancelled = false;
    let stream = null;
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "user" }, audio: false })
      .then((mediaStream) => {
        if (cancelled) {
          mediaStream.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = mediaStream;
        setPreviewError("");
        if (videoEl) {
          videoEl.srcObject = mediaStream;
        }
      })
      .catch(() => {
        if (!cancelled) setPreviewError("Camera preview unavailable");
      });
    return () => {
      cancelled = true;
      if (stream) stream.getTracks().forEach((t) => t.stop());
      if (videoEl) videoEl.srcObject = null;
    };
  }, [enabled]);

  return (
    <div className="relative aspect-video w-full max-w-xs overflow-hidden rounded-2xl border border-slate-200 bg-slate-900 shadow-inner">
      {enabled && !previewError ? (
        <video
          ref={videoRef}
          autoPlay
          muted
          playsInline
          className={`h-full w-full object-cover ${mirror ? "-scale-x-100" : ""}`}
        />
      ) : (
        <div className="flex h-full w-full flex-col items-center justify-center gap-2">
          <PersonAvatar name={displayName} photoURL={photoURL} size={56} />
          <span className="text-[11px] font-medium text-slate-300">
            {previewError || "Camera off"}
          </span>
        </div>
      )}
    </div>
  );
};

const MeetingPanel = ({
  groupId = "",
  groupName = "",
  members = [],
  turns = [],
  hands = [],
  floorSpeakerId = null,
  // The room's host (a group admin), used only as a SILENT-ROOM spotlight fallback.
  hostSpeakerId = null,
  currentUserId = "",
  readerLanguage = "en",
  isAdmin = false,
  canSpeak = false,
  // Unified mic: audio publishing + (in Live Show mode) live transcription.
  speaking = false,
  onStart,
  onStop,
  // SHOW MODE: `true` = Live Show (transcribed + translated), `false` = pre-show lobby.
  officialMode = true,
  // Host-driven "mute all guests" / "allow guests" stamps.
  muteAllAt = 0,
  allowMicsAt = 0,
  // Pre-join live meeting snapshot (participants already in the room).
  meetingInfo = null,
  // Hand-queue & moderation callbacks.
  onRaiseHand,
  onLowerHand,
  onRemoveHand,
  onClearHands,
  onGrantFloor,
  onToggleOfficialMode,
  officialBusy = false,
  onMuteAll,
  muteAllBusy = false,
  onAllowGuestMics,
  allowMicsBusy = false,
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

  // Interactive UI states
  const [layoutMode, setLayoutMode] = useState(MEETING_LAYOUT_MODES.SPOTLIGHT);
  const [bubblePage, setBubblePage] = useState(0);
  const [bubblePageSize, setBubblePageSize] = useState(MEETING_BUBBLE_PAGE_SIZE.desktop);
  const [gridPage, setGridPage] = useState(0);
  const [gridPageSize, setGridPageSize] = useState(MEETING_PAGE_SIZE.desktop);
  const [spotlightId, setSpotlightId] = useState(null);
  const [showRoster, setShowRoster] = useState(false);
  const [rosterSearch, setRosterSearch] = useState("");
  const [showReactions, setShowReactions] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [mirrorLocal, setMirrorLocal] = useState(true);
  const [stageCaptionsOn, setStageCaptionsOn] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [ending, setEnding] = useState(false);
  const [endError, setEndError] = useState("");

  // Pre-join preferences
  const [preJoinCamera, setPreJoinCamera] = useState(true);
  const [preJoinMic, setPreJoinMic] = useState(false);
  const speechAvailable = useSyncExternalStore(
    () => () => {},
    () => isBrowserSttAvailable(),
    () => true
  );

  // Live call duration clock
  const [elapsedMs, setElapsedMs] = useState(0);

  const stageContainerRef = useRef(null);

  // Responsive tile budgets
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return undefined;
    const query = window.matchMedia("(min-width: 1024px)");
    const apply = () => {
      setBubblePageSize(
        query.matches ? MEETING_BUBBLE_PAGE_SIZE.desktop : MEETING_BUBBLE_PAGE_SIZE.mobile
      );
      setGridPageSize(query.matches ? MEETING_PAGE_SIZE.desktop : MEETING_PAGE_SIZE.mobile);
    };
    apply();
    query.addEventListener?.("change", apply);
    return () => query.removeEventListener?.("change", apply);
  }, []);

  // Live call duration timer
  useEffect(() => {
    if (!meeting.connected || !meeting.connectedAt) return undefined;
    const startMs = meetingInfo?.startedAt
      ? Math.min(new Date(meetingInfo.startedAt).getTime() || meeting.connectedAt, meeting.connectedAt)
      : meeting.connectedAt;
    const tick = () => setElapsedMs(Math.max(0, Date.now() - startMs));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [meeting.connected, meeting.connectedAt, meetingInfo?.startedAt]);

  // Track browser fullscreen state
  useEffect(() => {
    if (typeof document === "undefined") return undefined;
    const onFs = () => setIsFullscreen(document.fullscreenElement === stageContainerRef.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => document.removeEventListener("fullscreenchange", onFs);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const el = stageContainerRef.current;
    if (!el || typeof document === "undefined") return;
    try {
      if (document.fullscreenElement === el) {
        await document.exitFullscreen();
      } else if (el.requestFullscreen) {
        await el.requestFullscreen();
      }
    } catch {
      // fullscreen unsupported or rejected
    }
  }, []);

  // SFU metadata is display data; the group roster is the fallback for a thin tile.
  const memberById = useMemo(
    () => new Map((members || []).map((member) => [String(member.userId), member])),
    [members]
  );
  const currentMember = memberById.get(String(currentUserId));

  const handMap = useMemo(
    () => new Map((hands || []).map((h) => [String(h.userId), h])),
    [hands]
  );
  const myHandRaised = handMap.has(String(currentUserId));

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

  // Latest reaction per participant (for tile badge)
  const latestReactionBySender = useMemo(() => {
    const map = new Map();
    for (const r of meeting.reactions || []) {
      if (r?.senderId) map.set(String(r.senderId), r);
    }
    return map;
  }, [meeting.reactions]);

  // THE STAGE (Spotlight mode) & GALLERY (Grid mode)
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

  const gridWindow = useMemo(
    () =>
      buildMeetingWindow({
        participants,
        activeSpeakerIds: meeting.activeSpeakerIds,
        floorSpeakerId,
        currentUserId,
        pageSize: gridPageSize,
        page: gridPage,
        focusIdentity: spotlightId,
      }),
    [
      participants,
      meeting.activeSpeakerIds,
      floorSpeakerId,
      currentUserId,
      gridPageSize,
      gridPage,
      spotlightId,
    ]
  );

  const goToBubblePage = useCallback((offset) => {
    setBubblePage((current) => Math.max(0, current + offset));
  }, []);

  const goToGridPage = useCallback((offset) => {
    setGridPage((current) => Math.max(0, current + offset));
  }, []);

  // Roster: raised hands sorted first (by queue seq), then standard participant ranking, filtered by search.
  const roster = useMemo(() => {
    const ranked = rankMeetingParticipants({
      participants,
      activeSpeakerIds: meeting.activeSpeakerIds,
      floorSpeakerId,
      currentUserId,
      focusIdentity: spotlightId,
    });
    const withHandsFirst = [...ranked].sort((a, b) => {
      const ha = handMap.get(String(a.identity));
      const hb = handMap.get(String(b.identity));
      if (ha && !hb) return -1;
      if (!ha && hb) return 1;
      if (ha && hb) return (ha.seq ?? 0) - (hb.seq ?? 0);
      return 0;
    });
    const q = rosterSearch.trim().toLowerCase();
    if (!q) return withHandsFirst;
    return withHandsFirst.filter((p) => (p.name || "").toLowerCase().includes(q));
  }, [
    participants,
    meeting.activeSpeakerIds,
    floorSpeakerId,
    currentUserId,
    spotlightId,
    handMap,
    rosterSearch,
  ]);

  // Optional stage caption (used when CC is toggled on or in fullscreen)
  const activeStageCaption = useMemo(() => {
    if (!stageCaptionsOn && !isFullscreen) return null;
    if (!officialMode) return null;
    const feed = buildCaptionFeed({ turns, readerLanguage, limit: 10 });
    const latest = feed[feed.length - 1];
    if (!latest) return null;
    const who = memberById.get(latest.speakerId);
    const speaker =
      latest.speakerId === String(currentUserId ?? "") ? "You" : who?.displayName || "Speaker";
    return { speaker, text: latest.text };
  }, [stageCaptionsOn, isFullscreen, officialMode, turns, readerLanguage, memberById, currentUserId]);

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

  // ---- unified mic internals ----------------------------------------------------------
  const speakingRef = useRef(speaking);
  const startingRef = useRef(false);
  const ownsMicRef = useRef(false);
  const startTimerRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    speakingRef.current = speaking;
    if (speaking) {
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

  const closeMicNow = useCallback(async () => {
    startingRef.current = false;
    if (startTimerRef.current) {
      clearTimeout(startTimerRef.current);
      startTimerRef.current = null;
    }
    await meeting.requestMic(false);
  }, [meeting]);

  const toggleUnifiedMic = useCallback(async () => {
    if (!meeting.connected) return;

    if (meeting.micEnabled) {
      try {
        if (officialMode) await Promise.resolve(onStop?.());
      } finally {
        await closeMicNow();
      }
      return;
    }

    startingRef.current = true;
    const published = await meeting.requestMic(true);
    if (!mountedRef.current) {
      if (published) await meeting.requestMic(false);
      return;
    }
    if (!published) {
      startingRef.current = false;
      return;
    }
    ownsMicRef.current = true;

    if (!officialMode) {
      startingRef.current = false;
      return;
    }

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
      await closeMicNow();
      return;
    }
    if (!mountedRef.current) return;
  }, [closeMicNow, meeting, officialMode, onStart, onStop]);

  // Handle Join click from the Green Room (respects preJoinCamera + preJoinMic)
  const handleJoin = useCallback(async () => {
    const room = await meeting.join({ camera: preJoinCamera });
    if (!room || !mountedRef.current) return;
    if (preJoinMic) {
      // Wait a microtask so `connected` settles before opening unified mic.
      setTimeout(() => {
        if (!mountedRef.current) return;
        void (async () => {
          startingRef.current = true;
          const published = await room.localParticipant
            ?.setMicrophoneEnabled(true)
            .then(() => true)
            .catch(() => false);
          if (!published) {
            startingRef.current = false;
            return;
          }
          ownsMicRef.current = true;
          if (officialMode) {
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
              await room.localParticipant?.setMicrophoneEnabled(false).catch(() => {});
            }
          } else {
            startingRef.current = false;
          }
        })();
      }, 150);
    }
  }, [meeting, preJoinCamera, preJoinMic, officialMode, onStart]);

  // Toggle Hand Raise in-meeting
  const toggleHandRaise = useCallback(() => {
    if (myHandRaised) {
      void onLowerHand?.();
    } else {
      void onRaiseHand?.();
    }
  }, [myHandRaised, onLowerHand, onRaiseHand]);

  // Keyboard shortcuts while connected (M=mic, V=camera, S=screen share, H=hand)
  useEffect(() => {
    if (!meeting.connected || typeof window === "undefined") return undefined;
    const onKeyDown = (event) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const tag = event.target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || event.target?.isContentEditable) {
        return;
      }
      const key = event.key?.toLowerCase();
      if (key === "m") {
        event.preventDefault();
        void toggleUnifiedMic();
      } else if (key === "v") {
        event.preventDefault();
        void meeting.toggleCamera();
      } else if (key === "s") {
        event.preventDefault();
        void meeting.toggleScreenShare();
      } else if (key === "h" && (onRaiseHand || onLowerHand)) {
        event.preventDefault();
        toggleHandRaise();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [meeting, toggleUnifiedMic, toggleHandRaise, onRaiseHand, onLowerHand]);

  // Tell the group footer that the meeting owns the mic.
  useEffect(() => {
    onMeetingConnectedChange?.(meeting.connected);
  }, [onMeetingConnectedChange, meeting.connected]);

  // Leaving the call stops transcription cleanly.
  const prevConnectedRef = useRef(false);
  useEffect(() => {
    const wasConnected = prevConnectedRef.current;
    prevConnectedRef.current = meeting.connected;
    if (!meeting.connected) ownsMicRef.current = false;
    if (wasConnected && !meeting.connected && speaking) {
      void Promise.resolve(onStop?.());
    }
  }, [meeting.connected, speaking, onStop]);

  // Continuous reconciliation for unified mic in Live Show mode.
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

  // HOST "MUTE ALL GUESTS"
  const liveMuteAllAt = muteAllAt;
  useEffect(() => {
    if (!liveMuteAllAt) return;
    if (isAdmin) return;
    if (speaking) void Promise.resolve(onStop?.());
    void meeting.forceMute();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveMuteAllAt, isAdmin]);

  // HOST "ALLOW GUEST MICS": refresh notice cleanly when host restores mics.
  useEffect(() => {
    if (!allowMicsAt) return;
    meeting.dismissNotice();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allowMicsAt]);

  const preJoinPeople = Array.isArray(meetingInfo?.participants) ? meetingInfo.participants : [];
  const liveInLobby = meetingInfo?.status === "live";

  return (
    <div
      ref={stageContainerRef}
      className="relative flex min-h-0 flex-1 flex-col bg-white"
    >
      <header className="flex shrink-0 items-center gap-2 border-b border-slate-200 px-2 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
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
            {meeting.connected && (
              <span className="hidden shrink-0 items-center gap-1 rounded-full bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-slate-600 sm:inline-flex">
                <Clock className="h-2.5 w-2.5" aria-hidden="true" />
                {formatMeetingDuration(elapsedMs)}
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

        {meeting.connected && (
          <>
            <button
              type="button"
              onClick={() =>
                setLayoutMode((mode) =>
                  mode === MEETING_LAYOUT_MODES.SPOTLIGHT
                    ? MEETING_LAYOUT_MODES.GRID
                    : MEETING_LAYOUT_MODES.SPOTLIGHT
                )
              }
              aria-pressed={layoutMode === MEETING_LAYOUT_MODES.GRID}
              title={
                layoutMode === MEETING_LAYOUT_MODES.GRID
                  ? "Switch to Spotlight view"
                  : "Switch to Grid view"
              }
              aria-label={
                layoutMode === MEETING_LAYOUT_MODES.GRID
                  ? "Switch to Spotlight view"
                  : "Switch to Grid view"
              }
              className={`flex h-9 w-9 items-center justify-center rounded-lg transition ${
                layoutMode === MEETING_LAYOUT_MODES.GRID
                  ? "bg-amber-100 text-amber-700"
                  : "text-slate-500 hover:bg-slate-100"
              }`}
            >
              <LayoutGrid className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => setStageCaptionsOn((v) => !v)}
              aria-pressed={stageCaptionsOn}
              title={stageCaptionsOn ? "Hide stage captions" : "Show live captions on stage"}
              aria-label={stageCaptionsOn ? "Hide stage captions" : "Show live captions on stage"}
              className={`flex h-9 w-9 items-center justify-center rounded-lg transition ${
                stageCaptionsOn ? "bg-amber-100 text-amber-700" : "text-slate-500 hover:bg-slate-100"
              }`}
            >
              <Captions className="h-4 w-4" aria-hidden="true" />
            </button>

            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-pressed={isFullscreen}
              title={isFullscreen ? "Exit fullscreen" : "Fullscreen stage"}
              aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen stage"}
              className="hidden h-9 w-9 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 sm:flex"
            >
              {isFullscreen ? (
                <Minimize2 className="h-4 w-4" aria-hidden="true" />
              ) : (
                <Maximize2 className="h-4 w-4" aria-hidden="true" />
              )}
            </button>
          </>
        )}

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
          title="Participants & hand queue"
          className={`relative flex h-9 w-9 items-center justify-center rounded-lg ${
            showRoster ? "bg-amber-100 text-amber-700" : "text-slate-500 hover:bg-slate-100"
          }`}
        >
          <Users className="h-4 w-4" />
          {hands.length > 0 && (
            <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[9px] font-bold text-white">
              {hands.length}
            </span>
          )}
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

      {/* Remote AUDIO host */}
      <div ref={meeting.setAudioHost} className="hidden" aria-hidden="true" />

      {!meeting.connected ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-4 text-center">
          {meeting.status === MEETING_STATUS.JOINING ||
          meeting.status === MEETING_STATUS.RECONNECTING ? (
            <>
              <LoaderCircle className="h-7 w-7 animate-spin text-amber-500" />
              <p className="text-sm font-semibold text-slate-700">
                {meetingStatusLabel(meeting.status)}
              </p>
              <button
                type="button"
                onClick={() => void leave()}
                className="mt-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
            </>
          ) : (
            <>
              {/* Green Room Pre-Join Preview */}
              <PreJoinPreview
                enabled={preJoinCamera}
                mirror={mirrorLocal}
                displayName={currentMember?.displayName || "You"}
                photoURL={currentMember?.photoURL}
              />

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPreJoinCamera((v) => !v)}
                  aria-pressed={preJoinCamera}
                  className={`flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold transition ${
                    preJoinCamera
                      ? "bg-slate-900 text-white"
                      : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  {preJoinCamera ? (
                    <Video className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <VideoOff className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {preJoinCamera ? "Camera on" : "Camera off"}
                </button>
                <button
                  type="button"
                  onClick={() => setPreJoinMic((v) => !v)}
                  aria-pressed={preJoinMic}
                  className={`flex h-9 items-center gap-1.5 rounded-xl px-3 text-xs font-semibold transition ${
                    preJoinMic
                      ? "bg-emerald-600 text-white"
                      : "border border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                  }`}
                >
                  {preJoinMic ? (
                    <Mic className="h-3.5 w-3.5" aria-hidden="true" />
                  ) : (
                    <MicOff className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {preJoinMic ? "Unmuted on join" : "Muted on join"}
                </button>
              </div>

              {liveInLobby && (
                <div className="flex items-center gap-1.5 rounded-full bg-emerald-50 px-3 py-1 text-[11px] font-semibold text-emerald-700">
                  <Radio className="h-3 w-3 animate-pulse text-rose-500" aria-hidden="true" />
                  Show in progress
                  {preJoinPeople.length > 0 && ` · ${preJoinPeople.length} active`}
                </div>
              )}

              <div className="space-y-1">
                <h3 className="text-sm font-bold text-slate-900">Join the virtual show</h3>
                <p className="max-w-xs text-xs leading-5 text-slate-500">
                  Everyone can watch, react, and present.{" "}
                  {officialMode
                    ? "Your voice is transcribed and translated automatically."
                    : "Pre-show lobby mode (audio/video only)."}
                </p>
              </div>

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
                onClick={() => void handleJoin()}
                disabled={meeting.status === MEETING_STATUS.JOINING || meeting.supported === false}
                className="flex min-h-11 items-center gap-2 rounded-xl bg-amber-500 px-5 text-sm font-semibold text-white shadow-sm hover:bg-amber-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:cursor-not-allowed disabled:bg-slate-300"
              >
                <Video className="h-4 w-4" />
                {meeting.error ? "Retry join" : "Join meeting"}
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

          {!meeting.micPermissionAllowed && !isAdmin && (
            <div className="flex items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-1.5">
              <p className="flex items-center gap-1.5 text-[11px] font-semibold text-amber-800" role="status">
                <VolumeX className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Host muted guest microphones. Raise your hand to request to speak.
              </p>
            </div>
          )}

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

          {/* MAIN STAGE: Spotlight OR Grid Gallery */}
          {layoutMode === MEETING_LAYOUT_MODES.GRID ? (
            <div className="relative flex min-h-0 flex-1 flex-col gap-2 p-2">
              <div className="grid min-h-0 flex-1 grid-cols-2 gap-2 overflow-y-auto md:grid-cols-3">
                {gridWindow.tiles.map((participant) => (
                  <MediaTile
                    key={participant.identity}
                    participant={participant}
                    attachCamera={meeting.attachCamera}
                    mirrorLocal={mirrorLocal}
                    tall
                    speaking={isSpeakingParticipant({
                      identity: participant.identity,
                      activeSpeakerIds: meeting.activeSpeakerIds,
                      floorSpeakerId,
                    })}
                    isFloorHolder={String(participant.identity) === String(floorSpeakerId ?? "")}
                    isSpotlighted={
                      Boolean(spotlightId) && String(spotlightId) === String(participant.identity)
                    }
                    handRaised={handMap.has(String(participant.identity))}
                    latestReaction={latestReactionBySender.get(String(participant.identity)) || null}
                    onSpotlight={(id) => {
                      setSpotlightId(id);
                      if (id) setLayoutMode(MEETING_LAYOUT_MODES.SPOTLIGHT);
                    }}
                  />
                ))}
              </div>

              {/* Floating reactions overlay in grid mode too */}
              {meeting.reactions.length > 0 && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-x-4 bottom-12 flex items-end justify-end gap-2 overflow-hidden"
                >
                  {meeting.reactions.map((item) => (
                    <div key={item.id} className="animate-meeting-reaction flex flex-col items-center gap-0.5">
                      <span className="text-3xl drop-shadow">{item.emoji}</span>
                      <span className="rounded-full bg-black/65 px-1.5 py-0.5 text-[10px] text-white">
                        {item.senderName}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {gridWindow.pageCount > 1 && (
                <div className="flex shrink-0 items-center justify-center gap-2 text-[11px] text-slate-500">
                  <button
                    type="button"
                    onClick={() => goToGridPage(-1)}
                    disabled={!gridWindow.hasPrev}
                    aria-label="Previous grid page"
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 disabled:opacity-40"
                  >
                    <ChevronLeft className="h-4 w-4" />
                  </button>
                  <span className="tabular-nums">
                    {gridWindow.page + 1} / {gridWindow.pageCount}
                  </span>
                  <button
                    type="button"
                    onClick={() => goToGridPage(1)}
                    disabled={!gridWindow.hasNext}
                    aria-label="Next grid page"
                    className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-200 disabled:opacity-40"
                  >
                    <ChevronRight className="h-4 w-4" />
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
              <SpotlightStage
                participant={stage.spotlight}
                attachCamera={meeting.attachCamera}
                attachScreenShare={meeting.attachScreenShare}
                mirrorLocal={mirrorLocal}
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
                handRaised={
                  stage.spotlight ? handMap.has(String(stage.spotlight.identity)) : false
                }
                reactions={meeting.reactions}
                stageCaption={activeStageCaption}
                onTogglePin={setSpotlightId}
              />

              {stage.bubbles.length > 0 && (
                <div className="shrink-0">
                  <div className="grid grid-cols-4 gap-2 lg:grid-cols-6">
                    {stage.bubbles.map((participant) => (
                      <MediaTile
                        key={participant.identity}
                        participant={participant}
                        attachCamera={meeting.attachCamera}
                        mirrorLocal={mirrorLocal}
                        speaking={isSpeakingParticipant({
                          identity: participant.identity,
                          activeSpeakerIds: meeting.activeSpeakerIds,
                          floorSpeakerId,
                        })}
                        isFloorHolder={String(participant.identity) === String(floorSpeakerId ?? "")}
                        isSpotlighted={
                          Boolean(spotlightId) && String(spotlightId) === String(participant.identity)
                        }
                        handRaised={handMap.has(String(participant.identity))}
                        latestReaction={latestReactionBySender.get(String(participant.identity)) || null}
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
          )}

          {/* Participants Roster + Hand Queue Drawer */}
          {showRoster && (
            <div className="max-h-52 shrink-0 overflow-y-auto border-t border-slate-200 bg-slate-50/70 px-2 py-2">
              <div className="mb-1.5 flex items-center gap-2 px-1">
                <div className="relative flex-1">
                  <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
                  <input
                    value={rosterSearch}
                    onChange={(e) => setRosterSearch(e.target.value)}
                    placeholder="Find participant…"
                    aria-label="Filter participants"
                    className="h-7 w-full rounded-lg border border-slate-200 bg-white pl-7 pr-2 text-xs text-slate-700 outline-none focus:border-amber-400"
                  />
                </div>
                {isAdmin && hands.length > 0 && onClearHands && (
                  <button
                    type="button"
                    onClick={() => void onClearHands()}
                    className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[10px] font-semibold text-slate-600 hover:bg-slate-100"
                  >
                    Clear hands ({hands.length})
                  </button>
                )}
              </div>
              <ul className="space-y-0.5">
                {roster.map((participant) => {
                  const isSpk = isSpeakingParticipant({
                    identity: participant.identity,
                    activeSpeakerIds: meeting.activeSpeakerIds,
                    floorSpeakerId,
                  });
                  const isSpotlighted =
                    String(participant.identity) === String(stage.spotlightId ?? "");
                  const hand = handMap.get(String(participant.identity));
                  return (
                    <li
                      key={participant.identity}
                      className={`flex items-center gap-1.5 rounded-lg px-2 py-1 ${
                        isSpotlighted ? "bg-indigo-50" : "hover:bg-white"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() =>
                          setSpotlightId(isSpotlighted ? null : participant.identity)
                        }
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <span
                          aria-hidden="true"
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            isSpk ? "animate-pulse bg-emerald-500" : "bg-slate-300"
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
                      </button>

                      {hand && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold text-amber-800">
                          <Hand className="h-2.5 w-2.5" aria-hidden="true" />
                          #{hand.seq ?? ""}
                        </span>
                      )}
                      {String(participant.identity) === String(floorSpeakerId ?? "") && (
                        <span className="rounded bg-amber-100 px-1 text-[9px] font-bold uppercase text-amber-700">
                          floor
                        </span>
                      )}
                      {isAdmin && hand && onGrantFloor && !floorSpeakerId && (
                        <button
                          type="button"
                          onClick={() => void onGrantFloor(participant.identity)}
                          className="rounded bg-amber-500 px-1.5 py-0.5 text-[9px] font-bold text-white hover:bg-amber-600"
                        >
                          Spotlight
                        </button>
                      )}
                      {isAdmin && hand && onRemoveHand && (
                        <button
                          type="button"
                          onClick={() => void onRemoveHand(participant.identity)}
                          aria-label={`Lower ${participant.name}'s hand`}
                          title="Lower hand"
                          className="rounded p-0.5 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      )}
                      {participant.micEnabled ? (
                        <Mic className="h-3 w-3 shrink-0 text-emerald-600" aria-label="Microphone on" />
                      ) : (
                        <MicOff className="h-3 w-3 shrink-0 text-slate-400" aria-label="Muted" />
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {/* Device & Shortcut Settings Popover */}
          {showSettings && (
            <div className="shrink-0 border-t border-slate-200 bg-slate-50 px-3 py-2.5 text-xs">
              <div className="mb-2 flex items-center justify-between">
                <p className="font-bold text-slate-800">Audio, Video & Shortcuts</p>
                <button
                  type="button"
                  onClick={() => setShowSettings(false)}
                  aria-label="Close settings"
                  className="rounded p-1 text-slate-400 hover:bg-slate-200 hover:text-slate-700"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Microphone
                  </span>
                  <select
                    value={meeting.activeAudioDeviceId}
                    onChange={(e) => void meeting.switchAudioDevice(e.target.value)}
                    className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-700"
                  >
                    {meeting.devices.audioInputs.length === 0 ? (
                      <option value="">Default microphone</option>
                    ) : (
                      meeting.devices.audioInputs.map((d, i) => (
                        <option key={d.deviceId || i} value={d.deviceId}>
                          {d.label || `Microphone ${i + 1}`}
                        </option>
                      ))
                    )}
                  </select>
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Camera
                  </span>
                  <select
                    value={meeting.activeVideoDeviceId}
                    onChange={(e) => void meeting.switchVideoDevice(e.target.value)}
                    className="h-8 rounded-lg border border-slate-200 bg-white px-2 text-xs text-slate-700"
                  >
                    {meeting.devices.videoInputs.length === 0 ? (
                      <option value="">Default camera</option>
                    ) : (
                      meeting.devices.videoInputs.map((d, i) => (
                        <option key={d.deviceId || i} value={d.deviceId}>
                          {d.label || `Camera ${i + 1}`}
                        </option>
                      ))
                    )}
                  </select>
                </label>
              </div>
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-slate-700">
                  <input
                    type="checkbox"
                    checked={mirrorLocal}
                    onChange={(e) => setMirrorLocal(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 accent-amber-500"
                  />
                  Mirror my video
                </label>
                <span className="text-[10px] text-slate-400">
                  Shortcuts: <kbd className="rounded border px-1">M</kbd> Mic ·{" "}
                  <kbd className="rounded border px-1">V</kbd> Video ·{" "}
                  <kbd className="rounded border px-1">S</kbd> Share ·{" "}
                  <kbd className="rounded border px-1">H</kbd> Hand
                </span>
              </div>
            </div>
          )}

          {/* Emoji Reaction Picker Popover */}
          {showReactions && (
            <div className="flex shrink-0 items-center justify-center gap-1.5 border-t border-slate-100 bg-slate-50/90 px-3 py-1.5">
              {REACTION_EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  onClick={() => {
                    void meeting.sendReaction(emoji);
                    setShowReactions(false);
                  }}
                  aria-label={`React with ${emoji}`}
                  className="flex h-9 w-9 items-center justify-center rounded-xl bg-white text-lg shadow-sm ring-1 ring-slate-200 transition hover:scale-110 hover:bg-amber-50 active:scale-95"
                >
                  {emoji}
                </button>
              ))}
            </div>
          )}

          {officialMode && !speechAvailable && (
            <p className="shrink-0 border-t border-amber-100 bg-amber-50 px-3 py-1.5 text-[11px] leading-4 text-amber-800">
              {speechUnavailableMessage()}
            </p>
          )}

          {/* Call controls */}
          <div className="flex max-h-[4.5rem] shrink-0 flex-nowrap items-center gap-1.5 overflow-x-auto border-t border-slate-200 px-2 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] [&>button]:shrink-0">
            {/* UNIFIED MIC */}
            <button
              type="button"
              onClick={() => void toggleUnifiedMic()}
              aria-label={unifiedMicLabel({ micOn: meeting.micEnabled, officialMode })}
              aria-pressed={micOn}
              aria-disabled={!micPlan.canToggle || (!meeting.micPermissionAllowed && !isAdmin)}
              title={`${unifiedMicLabel({ micOn: meeting.micEnabled, officialMode })} (M)`}
              className={`flex h-11 items-center gap-2 rounded-xl px-3 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                !meeting.micPermissionAllowed && !isAdmin
                  ? "cursor-not-allowed bg-slate-200 text-slate-500"
                  : micOn
                  ? "bg-rose-600 text-white hover:bg-rose-700"
                  : "bg-emerald-600 text-white hover:bg-emerald-700"
              }`}
            >
              {micOn ? <Mic className="h-5 w-5" /> : <MicOff className="h-5 w-5" />}
              <span className="hidden sm:inline">
                {unifiedMicLabel({ micOn: meeting.micEnabled, officialMode })}
              </span>
            </button>

            {/* CAMERA */}
            <button
              type="button"
              onClick={() => void meeting.toggleCamera()}
              aria-label={meeting.cameraEnabled ? "Turn camera off" : "Turn camera on"}
              title={meeting.cameraEnabled ? "Turn camera off (V)" : "Turn camera on (V)"}
              className={`flex h-11 w-11 items-center justify-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                meeting.cameraEnabled
                  ? "bg-slate-800 text-white hover:bg-slate-900"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              }`}
            >
              {meeting.cameraEnabled ? <Video className="h-5 w-5" /> : <VideoOff className="h-5 w-5" />}
            </button>

            {/* SCREEN SHARE */}
            <button
              type="button"
              onClick={() => void meeting.toggleScreenShare()}
              aria-pressed={meeting.screenShareEnabled}
              aria-label={meeting.screenShareEnabled ? "Stop sharing screen" : "Share screen"}
              title={meeting.screenShareEnabled ? "Stop sharing screen (S)" : "Share screen (S)"}
              className={`flex h-11 w-11 items-center justify-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                meeting.screenShareEnabled
                  ? "bg-sky-600 text-white hover:bg-sky-700"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              }`}
            >
              {meeting.screenShareEnabled ? (
                <MonitorOff className="h-5 w-5" />
              ) : (
                <MonitorUp className="h-5 w-5" />
              )}
            </button>

            {/* RAISE / LOWER HAND */}
            {(onRaiseHand || onLowerHand) && (
              <button
                type="button"
                onClick={toggleHandRaise}
                aria-pressed={myHandRaised}
                aria-label={myHandRaised ? "Lower hand" : "Raise hand"}
                title={myHandRaised ? "Lower hand (H)" : "Raise hand (H)"}
                className={`flex h-11 w-11 items-center justify-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                  myHandRaised
                    ? "bg-amber-400 text-amber-950 hover:bg-amber-500"
                    : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                }`}
              >
                <Hand className="h-5 w-5" />
              </button>
            )}

            {/* REACTIONS */}
            <button
              type="button"
              onClick={() => setShowReactions((v) => !v)}
              aria-pressed={showReactions}
              aria-label="Send reaction"
              title="Send reaction"
              className={`flex h-11 w-11 items-center justify-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                showReactions
                  ? "bg-amber-100 text-amber-700"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              }`}
            >
              <Smile className="h-5 w-5" />
            </button>

            {/* DEVICE SETTINGS */}
            <button
              type="button"
              onClick={() => {
                if (!showSettings) void meeting.refreshDevices();
                setShowSettings((v) => !v);
              }}
              aria-pressed={showSettings}
              aria-label="Device settings"
              title="Device settings & shortcuts"
              className={`flex h-11 w-11 items-center justify-center rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${
                showSettings
                  ? "bg-amber-100 text-amber-700"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              }`}
            >
              <SlidersHorizontal className="h-4 w-4" />
            </button>

            {/* ADMIN: Live Show <-> pre-show lobby */}
            {isAdmin && onToggleOfficialMode && (
              <button
                type="button"
                onClick={() => void onToggleOfficialMode(!officialMode)}
                disabled={officialBusy}
                aria-pressed={officialMode}
                title={officialModeLabel({ officialMode })}
                className={`flex h-11 items-center gap-1.5 rounded-xl px-2.5 text-xs font-semibold focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 disabled:opacity-60 ${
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
                <span className="hidden xl:inline">{officialModeLabel({ officialMode })}</span>
                <span className="xl:hidden">{officialMode ? "ON" : "OFF"}</span>
              </button>
            )}

            {/* ADMIN: Mute all guests + Allow guests */}
            {isAdmin && onMuteAll && (
              <button
                type="button"
                onClick={() => void onMuteAll()}
                disabled={muteAllBusy}
                title="Mute all guests"
                className="flex h-11 items-center gap-1.5 rounded-xl bg-slate-100 px-2.5 text-xs font-semibold text-slate-700 hover:bg-rose-50 hover:text-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300 disabled:opacity-60"
              >
                {muteAllBusy ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <VolumeX className="h-4 w-4" aria-hidden="true" />
                )}
                <span className="hidden xl:inline">Mute all</span>
              </button>
            )}

            {isAdmin && onAllowGuestMics && (
              <button
                type="button"
                onClick={() => void onAllowGuestMics()}
                disabled={allowMicsBusy}
                title="Allow guests to unmute"
                aria-label="Allow guests to unmute"
                className="flex h-11 items-center gap-1.5 rounded-xl bg-slate-100 px-2.5 text-xs font-semibold text-slate-700 hover:bg-emerald-50 hover:text-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:opacity-60"
              >
                {allowMicsBusy ? (
                  <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Volume2 className="h-4 w-4" aria-hidden="true" />
                )}
                <span className="hidden xl:inline">Allow mics</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => void leave()}
              className="ml-auto flex min-h-11 items-center gap-2 rounded-xl bg-rose-600 px-3.5 text-sm font-semibold text-white hover:bg-rose-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-300"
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
