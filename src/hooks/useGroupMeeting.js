"use client";

// Group video meeting connection hook (SFU / LiveKit).
//
// RESPONSIBILITIES
// - fetch a short-lived access token from the group API (server-minted; no LIVEKIT_* value
//   is ever inlined into the bundle),
// - lazy-import `livekit-client` so the chat bundle is unchanged until a meeting is opened,
// - own the Room lifecycle: connect, participant list, active speakers, mic/camera state,
// - enforce the GROUP FLOOR: the microphone is off on join, cannot be enabled without the
//   floor (or moderator rights), and is force-muted again when the floor is lost,
// - clean up on unmount, explicit leave, and group switch.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
import {
  MEETING_DATA_TOPICS,
  MEETING_STATUS,
  decodeMeetingReaction,
  encodeMeetingReaction,
  parseParticipantMetadata,
  resolveMicPolicy,
  resolveSpeakingIds,
} from "@/lib/client/meeting";

// `livekit-client` is a heavy browser library: import it ONLY when someone actually joins.
const loadLiveKit = async () => {
  try {
    const mod = await import("livekit-client");
    return mod?.Room ? mod : null;
  } catch {
    return null;
  }
};

// Read the room's participants into a plain, render-safe array.
// `metadata` is display data only (name/photo/language) - the authoritative identity is the
// LiveKit participant identity, which the server set to the Mongo user id.
const serializeParticipants = (room) => {
  if (!room) return [];
  const list = [];
  const push = (participant, isLocal) => {
    if (!participant) return;
    const meta = parseParticipantMetadata(participant.metadata);
    const identity = String(participant.identity ?? "");
    if (!identity) return;
    const cameraPub = participant.getTrackPublication?.("camera");
    const screenPub = participant.getTrackPublication?.("screen_share");
    const cameraActive = Boolean(participant.isCameraEnabled) && !cameraPub?.isMuted;
    const screenActive =
      Boolean(participant.isScreenShareEnabled) ||
      (Boolean(screenPub?.track) && !screenPub?.isMuted);
    list.push({
      identity,
      name: participant.name || meta.displayName || (isLocal ? "You" : "Member"),
      photoURL: meta.photoURL ?? null,
      language: meta.language ?? null,
      isLocal: Boolean(isLocal),
      micEnabled: Boolean(participant.isMicrophoneEnabled),
      cameraEnabled: Boolean(participant.isCameraEnabled),
      screenShareEnabled: screenActive,
      cameraTrackSid: cameraActive ? String(cameraPub?.trackSid || cameraPub?.track?.sid || "cam") : null,
      screenShareTrackSid: screenActive
        ? String(screenPub?.trackSid || screenPub?.track?.sid || "screen")
        : null,
      connectionQuality: participant.connectionQuality || "unknown",
    });
  };
  push(room.localParticipant, true);
  const remotes = room.remoteParticipants;
  if (remotes && typeof remotes.forEach === "function") {
    remotes.forEach((participant) => push(participant, false));
  }
  return list;
};

const canPublishMicFromRoom = (room) => {
  const perms = room?.localParticipant?.permissions;
  if (!perms) return true;
  if (perms.canPublish === false) return false;
  const sources = perms.canPublishSources;
  if (!Array.isArray(sources) || sources.length === 0) return true;
  return sources.some(
    (source) => source === "microphone" || source === 2 || String(source).toLowerCase() === "microphone"
  );
};

const useGroupMeeting = ({
  groupId = "",
  enabled = false,
  canSpeak = false,
  currentUserId = "",
  floorSpeakerId = null,
  // OFFICIAL mode. `true` = floor-gated audio + transcription/translation.
  // `false` = open call: every joined participant may unmute, and no transcription starts.
  officialMode = true,
}) => {
  const [status, setStatus] = useState(MEETING_STATUS.IDLE);
  const [supported, setSupported] = useState(null); // null = unknown until the first join
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [participants, setParticipants] = useState([]);
  const [activeSpeakerIds, setActiveSpeakerIds] = useState([]);
  const [micEnabled, setMicEnabled] = useState(false);
  const [cameraEnabled, setCameraEnabled] = useState(false);
  const [screenShareEnabled, setScreenShareEnabled] = useState(false);
  const [micPermissionAllowed, setMicPermissionAllowed] = useState(true);
  const [roomName, setRoomName] = useState("");
  const [canPlaybackAudio, setCanPlaybackAudio] = useState(true);
  const [connectedAt, setConnectedAt] = useState(null);
  const [reactions, setReactions] = useState([]);
  const [devices, setDevices] = useState({ audioInputs: [], videoInputs: [] });
  const [activeAudioDeviceId, setActiveAudioDeviceId] = useState("");
  const [activeVideoDeviceId, setActiveVideoDeviceId] = useState("");
  // Bumped on every room event so non-video metadata stays fresh.
  const [revision, setRevision] = useState(0);

  const roomRef = useRef(null);
  const lkRef = useRef(null);
  const audioHostRef = useRef(null);
  const retryRef = useRef(0);
  const mountedRef = useRef(true);
  const leavingRef = useRef(false);
  const joinRef = useRef(null);
  const reactionTimersRef = useRef(new Set());

  const connected = status === MEETING_STATUS.CONNECTED;

  const pushReaction = useCallback(({ senderId, senderName, emoji }) => {
    if (!emoji) return;
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    setReactions((prev) => [...prev.slice(-14), { id, senderId: String(senderId || ""), senderName: senderName || "Member", emoji, createdAt: Date.now() }]);
    const timer = setTimeout(() => {
      reactionTimersRef.current.delete(timer);
      if (!mountedRef.current) return;
      setReactions((prev) => prev.filter((item) => item.id !== id));
    }, 3400);
    reactionTimersRef.current.add(timer);
  }, []);

  const refreshDevices = useCallback(async () => {
    try {
      const RoomClass = lkRef.current?.Room;
      let list = [];
      if (RoomClass?.getLocalDevices) {
        list = await RoomClass.getLocalDevices(undefined, false);
      } else if (typeof navigator !== "undefined" && navigator.mediaDevices?.enumerateDevices) {
        list = await navigator.mediaDevices.enumerateDevices();
      }
      const audioInputs = (list || []).filter((d) => d.kind === "audioinput");
      const videoInputs = (list || []).filter((d) => d.kind === "videoinput");
      if (mountedRef.current) {
        setDevices({ audioInputs, videoInputs });
        const room = roomRef.current;
        if (room?.getActiveDevice) {
          setActiveAudioDeviceId(room.getActiveDevice("audioinput") || "");
          setActiveVideoDeviceId(room.getActiveDevice("videoinput") || "");
        }
      }
    } catch {
      // device enumeration is best-effort
    }
  }, []);

  // Read the live room into React state (single source for participants + device flags).
  const sync = useCallback(() => {
    const room = roomRef.current;
    if (!room) {
      setParticipants([]);
      return;
    }
    setParticipants(serializeParticipants(room));
    setMicEnabled(Boolean(room.localParticipant?.isMicrophoneEnabled));
    setCameraEnabled(Boolean(room.localParticipant?.isCameraEnabled));
    setScreenShareEnabled(Boolean(room.localParticipant?.isScreenShareEnabled));
    setMicPermissionAllowed(canPublishMicFromRoom(room));
    setCanPlaybackAudio(room.canPlaybackAudio !== false);
    setRevision((n) => n + 1);
  }, []);

  const detachAudio = useCallback(() => {
    const host = audioHostRef.current;
    if (!host) return;
    while (host.firstChild) host.removeChild(host.firstChild);
  }, []);

  const join = useCallback(async ({ camera = true, audioDeviceId = "", videoDeviceId = "" } = {}) => {
    if (!groupId) return null;
    if (roomRef.current) return roomRef.current;
    leavingRef.current = false;
    setStatus(MEETING_STATUS.JOINING);
    setError("");
    setNotice("");

    // Lazy dependency load. A build without the package still runs the chat app; the panel
    // simply reports that meetings are unavailable.
    let lk = lkRef.current;
    if (!lk) {
      lk = await loadLiveKit();
      lkRef.current = lk;
    }
    if (!lk) {
      setSupported(false);
      setStatus(MEETING_STATUS.UNSUPPORTED);
      setError("Video meetings are not available in this build (missing livekit-client).");
      return null;
    }
    setSupported(true);
    // The token AND the WS URL come from the server, so no LIVEKIT_* value is baked in.
    let payload;
    try {
      const response = await apiFetch(
        `/groups/${encodeURIComponent(groupId)}/meeting/token`,
        { method: "POST" }
      );
      payload = response?.data ?? null;
    } catch (err) {
      setStatus(MEETING_STATUS.ERROR);
      setError(err?.message || "Could not join the meeting.");
      return null;
    }
    if (!payload?.token || !payload?.url) {
      setStatus(MEETING_STATUS.ERROR);
      setError("Video meetings are not configured on this server.");
      return null;
    }

    const { Room, RoomEvent } = lk;
    const room = new Room({ adaptiveStream: true, dynacast: true });
    roomRef.current = room;
    setRoomName(payload.roomName || "");

    const on = (event, handler) => {
      try {
        room.on(event, handler);
      } catch {
        // an older client build may not expose every event
      }
    };

    on(RoomEvent.ParticipantConnected, sync);
    on(RoomEvent.ParticipantDisconnected, sync);
    on(RoomEvent.ParticipantNameChanged, sync);
    on(RoomEvent.ParticipantMetadataChanged, sync);
    on(RoomEvent.ParticipantPermissionsChanged, () => {
      const allowed = canPublishMicFromRoom(room);
      setMicPermissionAllowed(allowed);
      if (!allowed) {
        setNotice("Your microphone was muted by a host.");
      }
      sync();
    });
    on(RoomEvent.ConnectionQualityChanged, sync);
    on(RoomEvent.TrackPublished, sync);
    on(RoomEvent.TrackUnpublished, sync);
    on(RoomEvent.LocalTrackPublished, sync);
    on(RoomEvent.LocalTrackUnpublished, sync);
    on(RoomEvent.TrackMuted, sync);
    on(RoomEvent.TrackUnmuted, sync);
    on(RoomEvent.LocalAudioSilenceDetected, () => {
      setNotice("Your microphone appears silent — check your selected audio device.");
    });
    on(RoomEvent.Reconnecting, () => setStatus(MEETING_STATUS.RECONNECTING));
    on(RoomEvent.Reconnected, () => {
      setStatus(MEETING_STATUS.CONNECTED);
      sync();
    });
    on(RoomEvent.DataReceived, (payload, participant, _kind, topic) => {
      const decoded = decodeMeetingReaction(payload, topic);
      if (!decoded) return;
      pushReaction({
        senderId: participant?.identity || "",
        senderName: participant?.name || "Member",
        emoji: decoded.emoji,
      });
    });
    on(RoomEvent.ActiveSpeakersChanged, (speakers) =>
      setActiveSpeakerIds((speakers || []).map((p) => String(p?.identity ?? "")).filter(Boolean))
    );
    on(RoomEvent.AudioPlaybackStatusChanged, () =>
      setCanPlaybackAudio(room.canPlaybackAudio !== false)
    );
    // Remote audio goes to ONE hidden host so a participant outside the visible page window
    // is still heard.
    on(RoomEvent.TrackSubscribed, (track) => {
      if (track?.kind === "audio") {
        try {
          const element = track.attach();
          element.setAttribute("playsinline", "true");
          audioHostRef.current?.appendChild(element);
        } catch {
          // autoplay/permission failure must not break the call
        }
      }
      sync();
    });
    on(RoomEvent.TrackUnsubscribed, (track) => {
      try {
        track.detach?.().forEach((element) => element.remove?.());
      } catch {
        // ignore
      }
      sync();
    });
    on(RoomEvent.Disconnected, () => {
      roomRef.current = null;
      if (!mountedRef.current) return;
      detachAudio();
      setParticipants([]);
      setActiveSpeakerIds([]);
      setMicEnabled(false);
      setCameraEnabled(false);
      setScreenShareEnabled(false);
      setConnectedAt(null);
      if (leavingRef.current) {
        setStatus(MEETING_STATUS.IDLE);
        return;
      }
      // Bounded reconnect: never an infinite loop.
      if (retryRef.current < 2) {
        retryRef.current += 1;
        setStatus(MEETING_STATUS.RECONNECTING);
        setTimeout(() => {
          if (mountedRef.current && !leavingRef.current) void joinRef.current?.();
        }, 1200 * retryRef.current);
      } else {
        setStatus(MEETING_STATUS.IDLE);
      }
    });

    try {
      await room.connect(payload.url, payload.token, { autoSubscribe: true });
      // startAudio must follow a user gesture; `join` is always called from a click.
      try {
        await room.startAudio();
      } catch {
        // the panel offers a "tap to enable audio" fallback when this fails
      }
      retryRef.current = 0;
      if (audioDeviceId && room.switchActiveDevice) {
        await room.switchActiveDevice("audioinput", audioDeviceId).catch(() => {});
      }
      if (videoDeviceId && room.switchActiveDevice) {
        await room.switchActiveDevice("videoinput", videoDeviceId).catch(() => {});
      }
      // Respect pre-join camera choice (default ON), MICROPHONE OFF.
      if (camera !== false) {
        try {
          await room.localParticipant.setCameraEnabled(true);
        } catch {
          // no camera / permission denied - joining with audio only is still valid
        }
      }
      try {
        await room.localParticipant.setMicrophoneEnabled(false);
      } catch {
        // ignore
      }
      setConnectedAt(Date.now());
      setStatus(MEETING_STATUS.CONNECTED);
      const sources = payload.canPublishSources;
      if (Array.isArray(sources) && !sources.includes("microphone")) {
        setMicPermissionAllowed(false);
        setNotice("Your microphone is muted by the host.");
      }
      sync();
      void refreshDevices();
      return room;
    } catch (err) {
      setStatus(MEETING_STATUS.ERROR);
      setError(err?.message || "Could not connect to the meeting.");
      try {
        await room.disconnect();
      } catch {
        // ignore
      }
      roomRef.current = null;
      return null;
    }
  }, [groupId, detachAudio, sync, pushReaction, refreshDevices]);

  // Keep the latest `join` reachable from the Disconnected handler (which is registered
  // once) without re-subscribing the room on every render.
  useEffect(() => {
    joinRef.current = join;
  }, [join]);

  // Explicit leave: no auto-reconnect is attempted afterwards.
  const leave = useCallback(async () => {
    leavingRef.current = true;
    const room = roomRef.current;
    roomRef.current = null;
    detachAudio();
    setParticipants([]);
    setActiveSpeakerIds([]);
    setMicEnabled(false);
    setCameraEnabled(false);
    setScreenShareEnabled(false);
    setMicPermissionAllowed(true);
    setConnectedAt(null);
    setReactions([]);
    setNotice("");
    setError("");
    setStatus(MEETING_STATUS.IDLE);
    if (room) {
      try {
        await room.disconnect();
      } catch {
        // ignore
      }
    }
  }, [detachAudio]);

  const leaveRef = useRef(leave);
  useEffect(() => {
    leaveRef.current = leave;
  }, [leave]);

  // MICROPHONE — free for every joined participant (the floor is a spotlight, not a permission).
  // A refused request is still reported rather than silently ignored.
  const toggleMic = useCallback(async () => {
    const room = roomRef.current;
    if (!room || !connected) return false;
    const next = !micEnabled;
    try {
      await room.localParticipant.setMicrophoneEnabled(next);
      setMicEnabled(next);
      setNotice("");
      return next;
    } catch (err) {
      setNotice(err?.message || "Could not change the microphone.");
      return micEnabled;
    }
  }, [connected, micEnabled]);

  // DETERMINISTIC microphone control (not a toggle). The unified mic sets an EXACT state
  // together with transcription, so a lost click/toggle race can never desync "audio is live"
  // from "captions are live".
  const requestMic = useCallback(async (next) => {
    const room = roomRef.current;
    if (!room || !connected) return false;
    const target = Boolean(next);
    if (target && !canPublishMicFromRoom(room)) {
      setNotice("Your microphone is muted by the host. Raise your hand or wait for host approval.");
      return false;
    }
    const policy = resolveMicPolicy({ participant: true, officialMode });
    if (!policy.allowed) {
      setNotice(policy.notice);
      return false;
    }
    try {
      await room.localParticipant.setMicrophoneEnabled(target);
      setMicEnabled(target);
      if (target) setNotice("");
      return target;
    } catch (err) {
      setNotice(err?.message || "Could not change the microphone.");
      return micEnabled;
    }
  }, [connected, micEnabled, officialMode]);

  // SCREEN SHARE — lets any participant present their screen or window.
  const toggleScreenShare = useCallback(async () => {
    const room = roomRef.current;
    if (!room || !connected) return false;
    const next = !screenShareEnabled;
    try {
      if (typeof room.localParticipant?.setScreenShareEnabled === "function") {
        await room.localParticipant.setScreenShareEnabled(next, { audio: true });
      } else if (typeof room.localParticipant?.setTrackEnabled === "function") {
        await room.localParticipant.setTrackEnabled("screen_share", next, { audio: true });
      } else {
        setNotice("Screen sharing is unavailable in this browser.");
        return false;
      }
      setScreenShareEnabled(next);
      setNotice("");
      sync();
      return next;
    } catch (err) {
      // User cancelling the browser screen picker throws NotAllowedError/AbortError — don't spam alarming errors.
      const msg = String(err?.message || "");
      if (!/cancel|abort|permission denied by system/i.test(msg)) {
        setNotice(msg || "Could not toggle screen share.");
      }
      return screenShareEnabled;
    }
  }, [connected, screenShareEnabled, sync]);

  // LIVE EMOJI REACTIONS over LiveKit DataChannel.
  const sendReaction = useCallback(async (emoji) => {
    const room = roomRef.current;
    if (!room || !connected) return false;
    const bytes = encodeMeetingReaction(emoji);
    if (!bytes) return false;
    pushReaction({
      senderId: String(room.localParticipant?.identity || currentUserId || ""),
      senderName: room.localParticipant?.name || "You",
      emoji,
    });
    try {
      await room.localParticipant.publishData(bytes, {
        reliable: false,
        topic: MEETING_DATA_TOPICS.REACTION,
      });
      return true;
    } catch {
      return false;
    }
  }, [connected, currentUserId, pushReaction]);

  // DEVICE SWITCHING (in-call mic / camera selector).
  const switchAudioDevice = useCallback(async (deviceId) => {
    const room = roomRef.current;
    if (!room?.switchActiveDevice || !deviceId) return false;
    try {
      await room.switchActiveDevice("audioinput", deviceId);
      setActiveAudioDeviceId(deviceId);
      setNotice("");
      return true;
    } catch (err) {
      setNotice(err?.message || "Could not switch microphone.");
      return false;
    }
  }, []);

  const switchVideoDevice = useCallback(async (deviceId) => {
    const room = roomRef.current;
    if (!room?.switchActiveDevice || !deviceId) return false;
    try {
      await room.switchActiveDevice("videoinput", deviceId);
      setActiveVideoDeviceId(deviceId);
      setNotice("");
      return true;
    } catch (err) {
      setNotice(err?.message || "Could not switch camera.");
      return false;
    }
  }, []);

  // HOST ACTION: "Mute all guests" closes THIS client's microphone immediately (the SFU also
  // revokes the publish permission, but the UI must never look unmuted while it is silent).
  const forceMute = useCallback(async () => {
    const room = roomRef.current;
    setMicEnabled(false);
    if (!room || !connected) return false;
    try {
      await room.localParticipant.setMicrophoneEnabled(false);
    } catch {
      // already off / device gone
    }
    return true;
  }, [connected]);

  // CAMERA — not floor-gated (the floor governs speaking, not being seen).
  const toggleCamera = useCallback(async () => {
    const room = roomRef.current;
    if (!room || !connected) return false;
    const next = !cameraEnabled;
    try {
      await room.localParticipant.setCameraEnabled(next);
      setCameraEnabled(next);
      return next;
    } catch (err) {
      setNotice(err?.message || "Could not change the camera.");
      return cameraEnabled;
    }
  }, [cameraEnabled, connected]);

  // Browser autoplay policy fallback ("tap to enable audio").
  const enableAudioPlayback = useCallback(async () => {
    const room = roomRef.current;
    if (!room) return false;
    try {
      await room.startAudio();
      setCanPlaybackAudio(true);
      return true;
    } catch {
      return false;
    }
  }, []);

  // NO FLOOR FORCE-MUTE. Losing the floor no longer closes the microphone: a show has concurrent
  // speakers, and a moderator who wants silence uses "Mute all guests" (which the server also
  // enforces at the SFU). The hook therefore never mutes someone because the floor moved.

  // Leaving when the panel closes keeps the SFU room clean (no ghost participant).
  useEffect(() => {
    if (enabled) return;
    if (roomRef.current) void leaveRef.current?.();
  }, [enabled]);

  // Switching groups must never keep the previous room connected.
  const previousGroupRef = useRef(groupId);
  useEffect(() => {
    if (previousGroupRef.current === groupId) return;
    previousGroupRef.current = groupId;
    if (roomRef.current) void leaveRef.current?.();
  }, [groupId]);

  // Unmount cleanup (route change, logout, drawer close with the panel unmounted).
  useEffect(() => {
    mountedRef.current = true;
    const timers = reactionTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      const room = roomRef.current;
      roomRef.current = null;
      if (room) {
        try {
          room.disconnect();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  // The audio host is a CALLBACK ref: no ref object is exposed to render, so the panel can
  // never read a ref during render (react-hooks/refs) while still receiving the element.
  const setAudioHost = useCallback((element) => {
    audioHostRef.current = element;
  }, []);

  // Imperative track attachment (camera or screen_share). Reuses an already-attached element
  // matching `trackSid` so unaffected tiles never blink when other participants join or mute.
  const attachTrack = useCallback((identity, host, { source = "camera", className = "h-full w-full object-cover" } = {}) => {
    const room = roomRef.current;
    if (!room || !host) return () => {};
    const id = String(identity ?? "");
    const participant =
      String(room.localParticipant?.identity ?? "") === id
        ? room.localParticipant
        : room.remoteParticipants?.get?.(id) ?? null;
    const publication = participant?.getTrackPublication?.(source);
    const track = publication?.track;
    if (!track || publication?.isMuted) return () => {};
    const trackSid = String(publication?.trackSid || track?.sid || source);
    const existing = host.querySelector?.(`[data-track-sid="${CSS.escape ? CSS.escape(trackSid) : trackSid}"]`);
    if (existing) {
      existing.className = className;
      return () => {
        try {
          track.detach(existing);
          existing.remove();
        } catch {
          // ignore
        }
      };
    }
    while (host.firstChild) host.removeChild(host.firstChild);
    let element = null;
    try {
      element = track.attach();
      element.setAttribute("playsinline", "true");
      element.dataset.trackSid = trackSid;
      element.className = className;
      host.appendChild(element);
    } catch {
      return () => {};
    }
    return () => {
      try {
        if (element) {
          track.detach(element);
          element.remove();
        }
      } catch {
        // ignore
      }
    };
  }, []);

  const attachCamera = useCallback(
    (identity, host, elementClassName = "h-full w-full object-cover") =>
      attachTrack(identity, host, { source: "camera", className: elementClassName }),
    [attachTrack]
  );

  const attachScreenShare = useCallback(
    (identity, host, elementClassName = "h-full w-full object-contain") =>
      attachTrack(identity, host, { source: "screen_share", className: elementClassName }),
    [attachTrack]
  );

  const dismissNotice = useCallback(() => setNotice(""), []);

  // Speaking set = SFU active speakers ∪ the group's floor holder.
  const speakingIds = useMemo(
    () => resolveSpeakingIds({ activeSpeakerIds, floorSpeakerId }),
    [activeSpeakerIds, floorSpeakerId]
  );

  const localParticipant = useMemo(
    () => participants.find((p) => p.identity === String(currentUserId)) || null,
    [participants, currentUserId]
  );

  return {
    status,
    connected,
    supported,
    error,
    notice,
    participants,
    participantCount: participants.length,
    activeSpeakerIds,
    speakingIds,
    micEnabled,
    cameraEnabled,
    screenShareEnabled,
    micPermissionAllowed,
    roomName,
    canPlaybackAudio,
    connectedAt,
    reactions,
    devices,
    activeAudioDeviceId,
    activeVideoDeviceId,
    revision,
    localParticipant,
    // Callback ref for the hidden audio host + imperative track attachers.
    setAudioHost,
    attachTrack,
    attachCamera,
    attachScreenShare,
    join,
    leave,
    toggleMic,
    requestMic,
    // Host-driven force mute ("Mute all guests"): closes the local microphone right away.
    forceMute,
    toggleCamera,
    toggleScreenShare,
    sendReaction,
    refreshDevices,
    switchAudioDevice,
    switchVideoDevice,
    enableAudioPlayback,
    dismissNotice,
    // The room mode this hook is driving: `true` = official (floor + transcription),
    // `false` = open call (free mic, no transcription).
    officialMode: officialMode !== false,
    openCall: officialMode === false,
  };
};

export default useGroupMeeting;
