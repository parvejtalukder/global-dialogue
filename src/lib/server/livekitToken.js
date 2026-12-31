// LiveKit access-token minting, implemented against the public JWT contract instead of the
// LiveKit server SDK.
//
// WHY NO SDK: a token is an HS256 JWT with a documented claim set. Minting it with
// `node:crypto` keeps the server dependency-free (so `next build` can never break on it)
// and makes the whole contract unit-testable with `node --test`, exactly like the rest of
// `lib/server`. The admin API (`livekitAdmin.js`) is a handful of Twirp POSTs.
//
// SECURITY: `LIVEKIT_API_SECRET` is read here and NEVER returned to a caller, logged, or
// inlined into the browser bundle. Only `LIVEKIT_URL` is handed to the client, and it is
// served by a Route Handler (`{ token, url, roomName }`), never as NEXT_PUBLIC_*.
import { createHmac, randomUUID } from "node:crypto";

export const LIVEKIT_TOKEN_TTL_SECONDS = 2 * 60 * 60; // 2 h; short enough to bound a removed member
export const LIVEKIT_ADMIN_TTL_SECONDS = 5 * 60;

const toBase64Url = (value) => Buffer.from(value).toString("base64url");

// JSON-ish JWT encoding: header + payload + HMAC-SHA256 signature.
export const encodeJwt = ({ header, payload, secret }) => {
  const head = toBase64Url(JSON.stringify(header));
  const body = toBase64Url(JSON.stringify(payload));
  const signature = createHmac("sha256", String(secret)).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${signature}`;
};

const splitToken = (token) => {
  const [head, body, signature] = String(token || "").split(".");
  return head && body && signature ? { head, body, signature } : null;
};

// Decode WITHOUT verifying - used by callers/tests that only need the claims.
export const decodeJwt = (token) => {
  const parts = splitToken(token);
  if (!parts) return null;
  try {
    return {
      header: JSON.parse(Buffer.from(parts.head, "base64url").toString("utf8")),
      payload: JSON.parse(Buffer.from(parts.body, "base64url").toString("utf8")),
      signature: parts.signature,
    };
  } catch {
    return null;
  }
};

// Constant-time-ish signature check (HMAC compare) for tests and defensive reads.
export const verifyJwt = ({ token, secret }) => {
  const parts = splitToken(token);
  if (!parts) return false;
  const expected = createHmac("sha256", String(secret))
    .update(`${parts.head}.${parts.body}`)
    .digest("base64url");
  return expected === parts.signature;
};

// A value counts as USABLE only when it is non-blank, not an unexpanded CI reference
// (`$(NAME)` from Azure Pipelines / `${NAME}` elsewhere) and not quoted. Those are the shapes
// that look "set" but can never work, and they must surface as a NAMED config problem rather
// than as an opaque SDK failure later.
const clean = (value) => String(value ?? "").trim().replace(/^["']|["']$/g, "");
const isUnexpandedRef = (value) => /^\$[({][^)}]*[)}]$/.test(String(value ?? ""));
const LIVEKIT_URL_SCHEMES = ["wss://", "ws://", "https://", "http://"];

// Server-side configuration. `configured` is the ONLY thing callers should branch on.
//
// The returned object carries the SECRET, so it must never be logged or serialised; use
// `livekitDiagnostics()` / `describeConfigFailure()` for anything observable.
export const readLivekitConfig = (env = process.env) => {
  const url = clean(env.LIVEKIT_URL).replace(/\/+$/, "");
  const apiKey = clean(env.LIVEKIT_API_KEY);
  const apiSecret = clean(env.LIVEKIT_API_SECRET);

  // NAMES + REASON only - never the values.
  const problems = [];
  if (!url) problems.push({ name: "LIVEKIT_URL", reason: "missing" });
  else if (isUnexpandedRef(url) || !LIVEKIT_URL_SCHEMES.some((scheme) => url.toLowerCase().startsWith(scheme))) {
    problems.push({ name: "LIVEKIT_URL", reason: "invalid" });
  }
  if (!apiKey) problems.push({ name: "LIVEKIT_API_KEY", reason: "missing" });
  else if (isUnexpandedRef(apiKey)) problems.push({ name: "LIVEKIT_API_KEY", reason: "invalid" });
  if (!apiSecret) problems.push({ name: "LIVEKIT_API_SECRET", reason: "missing" });
  else if (isUnexpandedRef(apiSecret)) problems.push({ name: "LIVEKIT_API_SECRET", reason: "invalid" });

  return { url, apiKey, apiSecret, configured: problems.length === 0, problems };
};

// Split a config object's problems into the two named buckets (no values, ever).
export const summarizeConfigProblems = (cfg = {}) => {
  const problems = Array.isArray(cfg?.problems) ? cfg.problems : [];
  return {
    missing: problems.filter((problem) => problem.reason === "missing").map((problem) => problem.name),
    invalid: problems.filter((problem) => problem.reason === "invalid").map((problem) => problem.name),
  };
};

// The user-facing explanation for an unusable configuration: which NAMES are wrong, never
// their values. Used by the 503 on the meeting endpoints.
export const describeConfigFailure = (cfg = {}) => {
  const { missing, invalid } = summarizeConfigProblems(cfg);
  const parts = [];
  if (missing.length) parts.push(`missing: ${missing.join(", ")}`);
  if (invalid.length) parts.push(`invalid: ${invalid.join(", ")}`);
  return parts.length
    ? `Video meetings are not configured (${parts.join("; ")}).`
    : "Video meetings are not configured on this server.";
};

// PUBLIC, NON-SENSITIVE diagnostics for `/api/health` (and anything else observable).
// Reports booleans, KEY NAMES and the URL SCHEME only - never a key, a secret or the URL.
export const livekitDiagnostics = (env = process.env) => {
  const cfg = readLivekitConfig(env);
  const { missing, invalid } = summarizeConfigProblems(cfg);
  const scheme = String(clean(env.LIVEKIT_URL)).match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1] ?? null;
  return {
    configured: cfg.configured,
    missing,
    invalid,
    urlScheme: scheme ? scheme.toLowerCase() : null,
  };
};

// One stable room per group, so a meeting can be re-entered without creating a new room.
export const meetingRoomName = (groupId) => `group-${String(groupId)}`;

// Participant metadata travels as a JSON STRING (LiveKit's own contract). It is display
// data only - the AUTHORITATIVE identity is the JWT `sub`, and `canSpeak` is recomputed
// server-side on every token issue.
export const buildParticipantMetadata = ({
  displayName,
  photoURL,
  language,
  canSpeak,
  officialMode,
  moderator = false,
} = {}) =>
  JSON.stringify({
    displayName: displayName ?? null,
    photoURL: photoURL ?? null,
    language: language ?? null,
    canSpeak: Boolean(canSpeak),
    moderator: Boolean(moderator),
    // Informational: the room mode at join time. Authoritative state is the group document, and
    // a live toggle is broadcast (and enforced at the SFU), never inferred from this snapshot.
    officialMode: officialMode === true,
  });

// WHICH TRACKS MAY A PARTICIPANT PUBLISH?
//
// The TOKEN always allows camera + microphone, so a mid-call floor change never needs a token
// refresh and never forces a reconnect. Official mode is instead enforced at the SFU with
// `UpdateParticipant` (see livekitAdmin.updateParticipant), which narrows the allowed sources for
// a participant who does not hold the floor. An open call grants the microphone to everyone.
export const DEFAULT_PUBLISH_SOURCES = ["camera", "microphone", "screen_share", "screen_share_audio"];

export const publishSourcesFor = ({ officialMode, canSpeak } = {}) =>
  officialMode === true && !canSpeak ? ["camera"] : [...DEFAULT_PUBLISH_SOURCES];

// A joinable participant token.
//
// CAMERA **and** MICROPHONE are publishable: the SFU carries the floor speaker's native voice
// (and everyone's video) in real time. The SAME microphone is simultaneously the input of the
// browser's SpeechRecognition engine — both are driven by ONE unified, floor-gated mic in the
// meeting controls, so audio publishing and live transcription start/stop together.
//
// `canPublish` stays TRUE for members who do not hold the floor: the floor is live state that
// can change mid-call, and re-minting a token would force a reconnect. The client gates
// unmuting on the floor (and force-mutes when the floor is lost).
export const mintParticipantToken = ({
  apiKey,
  apiSecret,
  identity,
  name = null,
  metadata = null,
  room,
  ttlSeconds = LIVEKIT_TOKEN_TTL_SECONDS,
  nowMs = Date.now(),
  canPublishSources = DEFAULT_PUBLISH_SOURCES,
}) => {
  if (!apiKey || !apiSecret) throw new Error("LiveKit is not configured.");
  if (!identity) throw new Error("A participant identity is required.");
  if (!room) throw new Error("A room name is required.");
  const iat = Math.floor(nowMs / 1000);
  const sources = Array.isArray(canPublishSources) && canPublishSources.length > 0
    ? [...canPublishSources]
    : [...DEFAULT_PUBLISH_SOURCES];
  return encodeJwt({
    header: { alg: "HS256", typ: "JWT" },
    secret: apiSecret,
    payload: {
      iss: apiKey,
      sub: String(identity),
      nbf: iat,
      iat,
      exp: iat + Math.max(30, Number(ttlSeconds) || LIVEKIT_TOKEN_TTL_SECONDS),
      jti: randomUUID(),
      ...(name ? { name: String(name) } : {}),
      ...(metadata ? { metadata: String(metadata) } : {}),
      video: {
        roomJoin: true,
        room: String(room),
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        // Native voice + video travel over the SFU. A mute-all remint narrows this
        // list so a reconnect cannot restore a guest microphone the host revoked.
        canPublishSources: sources,
      },
    },
  });
};

// A short-lived RoomService (admin) token: room-scoped, NOT joinable.
export const mintAdminToken = ({
  apiKey,
  apiSecret,
  room,
  ttlSeconds = LIVEKIT_ADMIN_TTL_SECONDS,
  nowMs = Date.now(),
}) => {
  if (!apiKey || !apiSecret) throw new Error("LiveKit is not configured.");
  if (!room) throw new Error("A room name is required.");
  const iat = Math.floor(nowMs / 1000);
  return encodeJwt({
    header: { alg: "HS256", typ: "JWT" },
    secret: apiSecret,
    payload: {
      iss: apiKey,
      sub: apiKey,
      nbf: iat,
      iat,
      exp: iat + Math.max(15, Number(ttlSeconds) || LIVEKIT_ADMIN_TTL_SECONDS),
      jti: randomUUID(),
      video: { roomAdmin: true, room: String(room) },
    },
  });
};
