// Pure client helpers for group video meetings. Framework-free (no React, no DOM) so the
// 50-participant windowing, the active-speaker merge and the floor-aware mic policy are
// unit-testable with `node --test` instead of only in a browser.
import { readerText } from "./groupReducer.js";
import { DELETED_MESSAGE_PLACEHOLDER } from "../shared/messages.js";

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
//
// THE SHOW RULE: a joined participant may unmute. The rigid single-speaker floor was removed by
// product decision - a 50-person panel speaks NATURALLY (concurrent, speaker-scoped turns), and
// the moderator's "Mute all guests" action is what keeps the room clean. `canSpeak` (the floor
// holder / a moderator) is now a LABEL, not a permission: it drives the spotlight and the
// "you hold the floor" hint.
//
// `officialMode` only decides TRANSCRIPTION:
//   true  -> Live Show: an unmuted mic also opens a translated turn,
//   false -> Pre-Show Lobby: the mic is a plain call, no speech-to-text and no provider cost.
export const resolveMicPolicy = ({ participant = true, officialMode = true } = {}) => {
  const openCall = officialMode === false;
  if (!participant) {
    return {
      allowed: false,
      shouldMute: true,
      openCall,
      floorRequired: false,
      notice: "Join the group to use the microphone.",
    };
  }
  return {
    allowed: true,
    shouldMute: false,
    openCall,
    floorRequired: false,
    notice: "",
  };
};

// WHAT A ROOM MODE MEANS FOR THE MIC + TRANSCRIPTION, in one place (mirrors the server rule):
//
//   officialMode === true  -> Live Show: any participant may unmute, and the SAME mic drives
//                             transcription + translation (speaker-scoped, concurrent).
//   officialMode === false -> Pre-Show Lobby: any participant may unmute, and transcription is
//                             NEVER started (the server refuses voice turns outright).
export const micPolicyForMode = ({ officialMode = true, participant = true } = {}) => {
  const open = officialMode === false;
  return {
    openCall: open,
    officialMode: !open,
    allowed: Boolean(participant),
    transcribe: Boolean(participant) && !open,
    requiresFloor: false,
  };
};

// THE ONE UNIFIED MIC.
//
// A single control drives TWO things that must never diverge:
//   - LiveKit microphone publishing (everyone HEARS the speaker natively), and
//   - the browser SpeechRecognition engine (the transcript that becomes `group_turns`
//     and is translated into chat).
// In LIVE SHOW mode both are on together; in a PRE-SHOW LOBBY only the audio half exists
// (`transcribe === false`), because an open call has no turns.
export const resolveUnifiedMic = ({ participant = true, micOn = false, officialMode = true } = {}) => {
  const open = officialMode === false;
  const allowed = Boolean(participant);
  const on = allowed && Boolean(micOn);
  return {
    officialMode: !open,
    openCall: open,
    allowed,
    on,
    publish: on,
    transcribe: on && !open,
    // Muting is always allowed, so anyone can stop.
    canToggle: Boolean(allowed || micOn),
    notice: allowed ? "" : "Join the group to use the microphone.",
  };
};

export const unifiedMicLabel = ({ micOn = false, officialMode = true } = {}) => {
  const open = officialMode === false;
  if (micOn) return open ? "Mute microphone" : "Mute microphone & captions";
  return open ? "Unmute microphone" : "Unmute & translate";
};

// How long an open turn may stay SILENT before it is finalized automatically. Speakers no longer
// tap "Done": five seconds without a recognized word closes the turn cleanly (and a new one opens
// if they keep talking), so a 50-person show reads as a stream of short captions.
export const AUTO_FINALIZE_SILENCE_MS = 5000;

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
//
// In a PRE-SHOW LOBBY (`officialMode === false`) transcription must always be stopped (an open
// call has no turns). The floor is no longer consulted: a show speaker may stay unmuted while
// silent, and only an ABANDONED start (audio live, no transcript, no start in flight) is closed.
export const reconcileUnifiedMic = ({
  micOn = false,
  speaking = false,
  starting = false,
  ownsMic = false,
  officialMode = true,
} = {}) => ({
  closeMic: Boolean(micOn && !speaking && !starting),
  stopTranscription:
    Boolean(ownsMic && speaking && !micOn) || (officialMode === false && Boolean(speaking)),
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
// Spotlight priority:
//   1. a MANUAL PIN (the viewer explicitly chose someone) - always wins;
//   2. an ACTIVE SCREEN SHARER (presentation takes the big stage automatically);
//   3. a LiveKit ACTIVE SPEAKER (native audio levels) - in a show, the person TALKING is the
//      person to watch, and the stage switches smoothly as the audio moves between speakers;
//   4. the FLOOR holder / HOST (the moderated speaker, or the room's host when nobody is loud);
//   5. SELF-FALLBACK: with nobody speaking, show the local user large, so the stage is never
//      empty and the viewer can check their own camera;
//   6. the first participant, purely so a silent room still renders something.
// Returns the participant OBJECT (or null for an empty room).
export const pickSpotlight = ({
  participants = [],
  activeSpeakerIds = [],
  floorSpeakerId = null,
  hostSpeakerId = null,
  currentUserId = "",
  pinnedId = null,
} = {}) => {
  const list = Array.isArray(participants) ? participants : [];
  if (!list.length) return null;
  const byIdentity = new Map(list.map((p) => [String(p?.identity ?? ""), p]));
  const find = (id) => (id == null || String(id) === "" ? null : byIdentity.get(String(id)) ?? null);

  return (
    find(pinnedId) ||
    list.find((p) => Boolean(p?.screenShareEnabled)) ||
    (activeSpeakerIds || []).map((id) => find(id)).find(Boolean) ||
    find(floorSpeakerId) ||
    find(hostSpeakerId) ||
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
  hostSpeakerId = null,
  currentUserId = "",
  pinnedId = null,
  pageSize = MEETING_BUBBLE_PAGE_SIZE.desktop,
  page = 0,
} = {}) => {
  const spotlight = pickSpotlight({
    participants,
    activeSpeakerIds,
    floorSpeakerId,
    hostSpeakerId,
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

// ---- STATIC LANGUAGE LABEL (per caption) ----------------------------------------------
//
// The viewer's reading language is DB-backed (profile language + the room preference the server
// records), so the board offers NO in-call selector. This helper only renders the small,
// read-only language tag next to a translated caption (`EN` / `BN` / …); it defaults to EN for
// the first paint before the hook has a group open.
export const readingLanguageLabel = (language) => {
  const code = String(language ?? "").trim();
  return code ? code.toUpperCase() : "EN";
};

// ---- LIVE TRANSLATION CAPTION BOARD ---------------------------------------------------
//
// The right rail (desktop) / the section below the stage (mobile) renders a CONTINUOUS feed of
// spoken turns in the viewer's language. This helper is the whole selection + language rule,
// kept pure so it is unit-testable without a DOM:
//
//   - VOICE turns only (a typed message belongs to the chat, not the caption board),
//   - EMPTY turns, deleted flags AND "This message was deleted" tombstones are dropped, so a
//     deletion never leaves a cluttering line behind,
//   - the text is the viewer's translation when one exists, otherwise the source,
//   - the feed is chronological and capped, so a 50-person show never grows an unbounded list.
export const CAPTION_BOARD_LIMIT = 40;

const isTombstoneText = (value) => String(value ?? "").trim() === DELETED_MESSAGE_PLACEHOLDER;

export const buildCaptionFeed = ({ turns = [], readerLanguage = "", limit = CAPTION_BOARD_LIMIT } = {}) => {
  const max = Math.max(1, Math.min(Number(limit) || CAPTION_BOARD_LIMIT, 200));
  const feed = [];
  const seen = new Set();
  for (const turn of turns || []) {
    if (!turn || turn.isDeleted === true) continue;
    if ((turn.kind || "voice") !== "voice") continue;
    // IDEMPOTENT BY TURN: even if a merge ever hands this function the same turn twice, the
    // board shows it ONCE (no duplicated caption lines).
    const key = String(turn.turnId ?? turn._id ?? "");
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    const original = String(turn.transcript?.originalText || "").trim();
    if (!original || isTombstoneText(original)) continue;
    const read = readerText(turn, readerLanguage);
    const translated = read?.showing === "translated";
    const text = String(read?.text || "").trim() || original;
    // A thin realtime payload can carry the placeholder as its only readable text even when the
    // `isDeleted` flag has not been merged yet - filter by CONTENT as well as by flag.
    if (!text || isTombstoneText(text)) continue;
    const speakerLanguage = turn.speakerLanguage ? String(turn.speakerLanguage).trim().toLowerCase() : null;
    feed.push({
      turnId: turn.turnId,
      speakerId: String(turn.speakerId ?? ""),
      live: turn.state !== "final",
      translated,
      text,
      originalText: original,
      speakerLanguage,
      language: translated ? String(readerLanguage || "").toLowerCase() : null,
      updatedAt: turn.updatedAt || turn.createdAt || null,
    });
  }
  return feed.slice(-max);
};

// The speaking client's own live words. CaptionBoard reads `turns` only, so the
// recognizer output has to land in that array immediately — including when the
// speaker is an admin whose `speakerId` is the room host.
export const speakerLiveCaptionTurn = ({
  groupId,
  turnId,
  speakerId,
  speakerLanguage = null,
  originalText = "",
  revision = 1,
} = {}) => ({
  groupId: String(groupId ?? ""),
  turnId,
  kind: "voice",
  speakerId: String(speakerId ?? ""),
  speakerLanguage: speakerLanguage ? String(speakerLanguage) : null,
  state: "recording",
  transcript: {
    originalText: String(originalText ?? ""),
    transcriptRevision: Number(revision) || 0,
    revision: Number(revision) || 0,
  },
  translations: {},
});

// The admin toggle's single source of wording (never a raw emoji, never a bare boolean).
export const officialModeLabel = ({ officialMode = true } = {}) =>
  officialMode ? "Live translation: ON" : "Live translation: OFF";

export const officialModeNotice = ({ officialMode = true } = {}) =>
  officialMode
    ? "Live Show: every unmuted speaker is transcribed and translated automatically."
    : "Pre-show lobby: an open audio/video call. No transcription, no translation cost.";

// ---- SHOW SHELL LAYOUT ----------------------------------------------------------------
//
// While the call is open the rail is a LIVE SHOW surface, not a chat: the Caption Board takes
// the FULL remaining height and the text timeline + composer are not rendered at all (which also
// means a phone can never pop the keyboard open mid-show). Closing/leaving the call restores the
// normal group chat immediately.
//
// Pure and framework-free, so the exact contract is unit-testable without a DOM.
export const meetingShellLayout = ({ meetingOpen = false } = {}) => {
  const open = Boolean(meetingOpen);
  return {
    meetingOpen: open,
    stageVisible: open,
    // The board owns the whole rail below the header (flex-1 min-h-0), not a capped strip.
    captionBoardExpanded: open,
    chatVisible: !open,
    composerVisible: !open,
  };
};

// ---- INTERACTIVE MEET ENHANCEMENTS (layout, reactions, timer, transcript export) -------
export const MEETING_LAYOUT_MODES = { SPOTLIGHT: "spotlight", GRID: "grid" };

export const REACTION_EMOJIS = ["👍", "👏", "❤️", "😂", "😮", "🎉"];
const REACTION_EMOJI_SET = new Set(REACTION_EMOJIS);

export const MEETING_DATA_TOPICS = { REACTION: "meeting:reaction" };

// Encode a reaction for LiveKit DataChannel (`Uint8Array`). Returns null for unsupported input.
export const encodeMeetingReaction = (emoji) => {
  const clean = String(emoji ?? "").trim();
  if (!REACTION_EMOJI_SET.has(clean)) return null;
  const json = JSON.stringify({ type: "reaction", emoji: clean, at: Date.now() });
  return new TextEncoder().encode(json);
};

// Decode an incoming LiveKit DataChannel payload safely. Only known reactions pass through.
export const decodeMeetingReaction = (payload, topic = MEETING_DATA_TOPICS.REACTION) => {
  if (topic && topic !== MEETING_DATA_TOPICS.REACTION) return null;
  if (!payload) return null;
  try {
    const raw =
      typeof payload === "string"
        ? payload
        : new TextDecoder().decode(payload instanceof Uint8Array ? payload : new Uint8Array(payload));
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.type !== "reaction") return null;
    const emoji = String(parsed.emoji ?? "").trim();
    if (!REACTION_EMOJI_SET.has(emoji)) return null;
    return { type: "reaction", emoji };
  } catch {
    return null;
  }
};

// Format live call duration (`mm:ss`, or `h:mm:ss` for >= 1h).
export const formatMeetingDuration = (elapsedMs) => {
  const totalSeconds = Math.max(0, Math.floor((Number(elapsedMs) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
};

// Format the caption feed as clean plain text for one-click transcript copy/export.
export const formatCaptionTranscript = ({
  feed = [],
  memberById = null,
  currentUserId = "",
  groupName = "Virtual Show",
} = {}) => {
  if (!Array.isArray(feed) || feed.length === 0) return "";
  const lookup =
    memberById instanceof Map
      ? memberById
      : new Map(
          Array.isArray(memberById) ? memberById.map((m) => [String(m?.userId ?? ""), m]) : []
        );
  const lines = [`${groupName || "Virtual Show"} — Live Transcript`];
  for (const item of feed) {
    if (!item?.text) continue;
    const mine = String(item.speakerId ?? "") === String(currentUserId ?? "");
    const member = lookup.get(String(item.speakerId ?? ""));
    const speaker = mine ? "You" : member?.displayName || "Speaker";
    let stamp = "";
    if (item.updatedAt) {
      try {
        stamp = `[${new Date(item.updatedAt).toLocaleTimeString([], {
          hour: "2-digit",
          minute: "2-digit",
        })}] `;
      } catch {
        stamp = "";
      }
    }
    const line = `${stamp}${speaker}: ${item.text}`;
    if (item.translated && item.originalText && item.originalText !== item.text) {
      lines.push(`${line} (${item.originalText})`);
    } else {
      lines.push(line);
    }
  }
  return lines.join("\n");
};
