// Pure client helpers for group video meetings. Framework-free (no React, no DOM) so the
// 50-participant windowing, the active-speaker merge and the floor-aware mic policy are
// unit-testable with `node --test` instead of only in a browser.

// Visible-tile budget. The window NEVER renders more than this, so a 50+ participant room
// cannot overwhelm a phone; the rest of the roster is still listed (and pageable).
export const MEETING_PAGE_SIZE = { desktop: 9, mobile: 4 };
export const MEETING_WINDOW_MAX = 12;

// Connection lifecycle (shared by the hook and the panel).
export const MEETING_STATUS = {
  IDLE: "idle",
  JOINING: "joining",
  CONNECTED: "connected",
  RECONNECTING: "reconnecting",
  ERROR: "error",
  UNSUPPORTED: "unsupported",
};

// WHO MAY SPEAK. This is the client mirror of the server rule in
// lib/server/meeting.js#canSpeakInMeeting: the current floor holder, or a moderator.
export const canPublishAudio = ({ holdsFloor = false, isAdmin = false } = {}) =>
  Boolean(holdsFloor || isAdmin);

// The visible "speaking" set = LiveKit's active speakers ∪ the group's floor holder.
// Merged (deduped) so a floor holder whose microphone is still connecting is highlighted,
// and an admin speaking over the floor is highlighted too.
export const resolveSpeakingIds = ({ activeSpeakerIds = [], floorSpeakerId = null } = {}) => {
  const ids = new Set();
  for (const value of activeSpeakerIds || []) {
    const id = String(value ?? "");
    if (id) ids.add(id);
  }
  if (floorSpeakerId != null && String(floorSpeakerId)) ids.add(String(floorSpeakerId));
  return [...ids];
};

export const isSpeakingParticipant = ({
  identity,
  activeSpeakerIds = [],
  floorSpeakerId = null,
} = {}) => resolveSpeakingIds({ activeSpeakerIds, floorSpeakerId }).includes(String(identity ?? ""));

// The one participant the grid pins into view: the FLOOR holder first (the moderated
// speaker), otherwise the first live active speaker reported by the SFU.
export const pickPrimarySpeaker = ({ activeSpeakerIds = [], floorSpeakerId = null } = {}) => {
  if (floorSpeakerId != null && String(floorSpeakerId)) return String(floorSpeakerId);
  const first = (activeSpeakerIds || []).map((id) => String(id ?? "")).find(Boolean);
  return first || null;
};

// Ranking order for tiles and the roster:
//   0 focused tile (admin spotlight) → 1 speaking → 2 self → 3 everyone else.
// The sort is STABLE (original index breaks ties) so tiles never jump between renders.
export const rankMeetingParticipants = ({
  participants = [],
  activeSpeakerIds = [],
  floorSpeakerId = null,
  currentUserId = "",
  focusIdentity = null,
} = {}) => {
  const speaking = new Set(resolveSpeakingIds({ activeSpeakerIds, floorSpeakerId }));
  const selfId = String(currentUserId ?? "");
  const focusId = focusIdentity != null ? String(focusIdentity) : "";
  const score = (participant) => {
    const identity = String(participant?.identity ?? "");
    if (focusId && identity === focusId) return 0;
    if (speaking.has(identity)) return 1;
    if (selfId && identity === selfId) return 2;
    return 3;
  };
  return (participants || [])
    .map((participant, index) => ({ participant, index }))
    .sort((a, b) => score(a.participant) - score(b.participant) || a.index - b.index)
    .map((entry) => entry.participant);
};

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

// The tile window.
//
// - `pageSize` is clamped to MEETING_WINDOW_MAX, so no configuration can render a wall of
//   tiles on a phone.
// - The PRIMARY SPEAKER is always visible: if the clamped page would not contain them, they
//   are spliced into the first slot (active-speaker focus) and the rest of the page follows.
// - Everything else is pageable; `hiddenCount` drives the "+N more" affordance.
export const buildMeetingWindow = ({
  participants = [],
  activeSpeakerIds = [],
  floorSpeakerId = null,
  currentUserId = "",
  pageSize = MEETING_PAGE_SIZE.desktop,
  page = 0,
  focusIdentity = null,
} = {}) => {
  const size = clamp(Number(pageSize) || MEETING_PAGE_SIZE.desktop, 1, MEETING_WINDOW_MAX);
  const ranked = rankMeetingParticipants({
    participants,
    activeSpeakerIds,
    floorSpeakerId,
    currentUserId,
    focusIdentity,
  });
  const total = ranked.length;
  const primarySpeakerId = pickPrimarySpeaker({ activeSpeakerIds, floorSpeakerId });

  if (total === 0) {
    return {
      tiles: [],
      total: 0,
      page: 0,
      pageCount: 1,
      hasPrev: false,
      hasNext: false,
      primarySpeakerId: null,
      hiddenCount: 0,
    };
  }

  const pageCount = Math.max(1, Math.ceil(total / size));
  const currentPage = clamp(Number(page) || 0, 0, pageCount - 1);
  const start = currentPage * size;
  let tiles = ranked.slice(start, start + size);

  if (primarySpeakerId) {
    const visible = tiles.some((p) => String(p?.identity) === primarySpeakerId);
    if (!visible) {
      const hero = ranked.find((p) => String(p?.identity) === primarySpeakerId);
      if (hero) tiles = [hero, ...tiles.slice(0, Math.max(0, size - 1))];
    }
  }

  return {
    tiles,
    total,
    page: currentPage,
    pageCount,
    hasPrev: currentPage > 0,
    hasNext: currentPage < pageCount - 1,
    primarySpeakerId,
    hiddenCount: Math.max(0, total - tiles.length),
  };
};

// FLOOR-AWARE MIC POLICY.
// A listener may join, watch and listen; they may not open their microphone, and a member
// who loses the floor mid-call is muted again (the hook applies `shouldMute`).
export const resolveMicPolicy = ({ canSpeak = false, micRequested = false } = {}) => {
  if (canSpeak) return { allowed: true, shouldMute: false, notice: "" };
  return {
    allowed: false,
    // Muted by default AND whenever the floor is lost.
    shouldMute: true,
    notice: micRequested
      ? "Raise your hand and wait for the floor to speak."
      : "You are muted until you hold the floor.",
  };
};

// THE ONE UNIFIED MIC.
//
// A single control drives TWO things that must never diverge:
//   - LiveKit microphone publishing (everyone HEARS the floor speaker natively), and
//   - the browser SpeechRecognition engine (the transcript that becomes `group_turns`
//     and is translated into chat).
// Both are floor-gated: `publish === transcribe` in every state, so the button can never
// leave one half on (e.g. audio live with no captions, or captions with no audio).
export const resolveUnifiedMic = ({ canSpeak = false, micOn = false } = {}) => {
  const allowed = Boolean(canSpeak);
  const on = allowed && Boolean(micOn);
  return {
    allowed,
    on,
    publish: on,
    transcribe: on,
    // Muting is always allowed, so a floor holder can always stop.
    canToggle: Boolean(canSpeak || micOn),
    notice: allowed ? "" : "Raise your hand and wait for the floor to speak.",
  };
};

export const unifiedMicLabel = ({ canSpeak = false, micOn = false } = {}) => {
  if (micOn) return "Mute & stop transcription";
  if (!canSpeak) return "Muted — hold the floor to speak";
  return "Unmute & speak";
};

// LIVE CAPTION for the meeting panel: the newest RECORDING turn of the floor holder, in the
// reader's language when a live translation has already landed. This is the same data the
// chat renders, surfaced next to the video so nobody has to scroll the transcript while
// someone is speaking.
export const liveCaption = ({ turns = [], readerLanguage = "", floorSpeakerId = null } = {}) => {
  const speaker = floorSpeakerId != null ? String(floorSpeakerId) : "";
  if (!speaker) return null;
  const active = [...(turns || [])]
    .reverse()
    .find((turn) => String(turn?.speakerId ?? "") === speaker && turn?.state === "recording");
  if (!active) return null;

  const originalText = active.transcript?.originalText || "";
  const language = String(readerLanguage || "").trim().toLowerCase();
  const translation = language ? active.translations?.[language] : null;
  const translatedText = translation?.text || "";
  const text = translatedText || originalText;
  if (!text) return null;

  return {
    turnId: active.turnId,
    speakerId: speaker,
    originalText,
    translatedText: translatedText || null,
    language: translatedText ? language : null,
    text,
    translated: Boolean(translatedText),
    revision: active.transcript?.transcriptRevision ?? 0,
  };
};

// RECONCILER for the unified mic.
//
// The panel observes the two halves (LiveKit publishing and browser transcription) and this
// pure rule says what must be corrected so they can never stay half-open:
//   - `closeMic`: audio is published without the floor, or a start was abandoned (no transcript
//     within the watchdog window). `starting` suppresses it while a start is legitimately in
//     flight.
//   - `stopTranscription`: transcription is running but the published audio disappeared
//     (device removed, SFU track ended, out-of-band mute). Restricted to a mic this panel
//     owns, so a chat-footer transcription started before joining is not killed.
export const reconcileUnifiedMic = ({
  canSpeak = false,
  micOn = false,
  speaking = false,
  starting = false,
  ownsMic = false,
} = {}) => ({
  closeMic: Boolean(micOn && (!canSpeak || (!speaking && !starting))),
  stopTranscription: Boolean(ownsMic && speaking && !micOn),
});

// How long to wait for a transcript to appear after the audio went live. SpeechRecognition can
// fail silently (unsupported browser, busy device, denied permission); past this window the
// mic is closed again so audio is never live without captions.
export const UNIFIED_MIC_START_TIMEOUT_MS = 5000;

// PARTICIPANT BUBBLES budget (compact tiles under the big spotlight). Bigger than the old grid
// because a bubble is small — but still capped, so a 50+ room never renders a wall of video.
export const MEETING_BUBBLE_PAGE_SIZE = { desktop: 12, mobile: 8 };

// WHO OWNS THE BIG SPOTLIGHT.
//
// Precedence, and the reason for it:
//   1. a MANUAL PIN (the viewer explicitly chose someone) — always wins;
//   2. the FLOOR holder (the moderated speaker — the one everybody should be looking at);
//   3. a LiveKit active speaker (native audio activity);
//   4. SELF-FALLBACK: with nobody speaking, show the local user large, so the stage is never
//      empty and the viewer can check their own camera;
//   5. the first participant, purely so a silent room still renders something.
// Returns the participant OBJECT (or null for an empty room).
export const pickSpotlight = ({
  participants = [],
  activeSpeakerIds = [],
  floorSpeakerId = null,
  currentUserId = "",
  pinnedId = null,
} = {}) => {
  const list = Array.isArray(participants) ? participants : [];
  if (!list.length) return null;
  const byIdentity = new Map(list.map((p) => [String(p?.identity ?? ""), p]));
  const find = (id) => (id == null || String(id) === "" ? null : byIdentity.get(String(id)) ?? null);

  return (
    find(pinnedId) ||
    find(floorSpeakerId) ||
    (activeSpeakerIds || []).map((id) => find(id)).find(Boolean) ||
    find(currentUserId) ||
    list[0]
  );
};

// ONE stage layout: the spotlighted participant + a PAGINATED strip of everyone else.
// The spotlight is ALWAYS excluded from the bubbles (nobody appears twice), and the remaining
// participants are ranked speaking-first so the strip reads naturally.
export const buildSpotlightLayout = ({
  participants = [],
  activeSpeakerIds = [],
  floorSpeakerId = null,
  currentUserId = "",
  pinnedId = null,
  pageSize = MEETING_BUBBLE_PAGE_SIZE.desktop,
  page = 0,
} = {}) => {
  const spotlight = pickSpotlight({
    participants,
    activeSpeakerIds,
    floorSpeakerId,
    currentUserId,
    pinnedId,
  });
  const spotlightId = spotlight ? String(spotlight.identity) : null;

  const others = (participants || []).filter(
    (participant) => String(participant?.identity ?? "") !== spotlightId
  );
  const ranked = rankMeetingParticipants({
    participants: others,
    floorSpeakerId,
    currentUserId,
  });

  const size = Math.min(
    Math.max(Number(pageSize) || MEETING_BUBBLE_PAGE_SIZE.desktop, 1),
    MEETING_WINDOW_MAX
  );
  const total = ranked.length;
  const pageCount = Math.max(1, Math.ceil(total / size));
  const currentPage = Math.min(Math.max(Number(page) || 0, 0), pageCount - 1);
  const start = currentPage * size;
  const bubbles = ranked.slice(start, start + size);

  return {
    spotlight,
    spotlightId,
    bubbles,
    total,
    page: currentPage,
    pageCount,
    hasPrev: currentPage > 0,
    hasNext: currentPage < pageCount - 1,
    hiddenCount: Math.max(0, total - bubbles.length),
  };
};

// LiveKit sends participant metadata as a JSON string; parse it defensively (a malformed
// or legacy value must never break a tile).
export const parseParticipantMetadata = (raw) => {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

export const participantInitials = (name) =>
  String(name || "?").trim().charAt(0).toUpperCase() || "?";

export const meetingStatusLabel = (status) => {
  switch (status) {
    case MEETING_STATUS.JOINING:
      return "Joining…";
    case MEETING_STATUS.CONNECTED:
      return "Connected";
    case MEETING_STATUS.RECONNECTING:
      return "Reconnecting…";
    case MEETING_STATUS.ERROR:
      return "Unavailable";
    case MEETING_STATUS.UNSUPPORTED:
      return "Not supported";
    default:
      return "Not joined";
  }
};
