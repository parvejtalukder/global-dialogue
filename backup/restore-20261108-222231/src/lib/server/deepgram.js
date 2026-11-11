// Deepgram streaming recognition adapter (SERVER-ONLY).
//
// Verified against official Deepgram documentation:
//   - Temporary token: POST https://api.deepgram.com/v1/auth/grant with
//     `Authorization: Token <API_KEY>` -> { access_token, expires_in: 30 }.
//     Default TTL 30 s; `ttl_seconds` may be raised (max 3600). The API key needs at
//     least MEMBER permissions; the token is used with `Bearer`. The websocket may
//     OUTLIVE the token (only the initial connection needs it).
//   - Streaming: `wss://api.deepgram.com/v1/listen` + `interim_results=true`;
//     `is_final` = definitive transcript up to that point; interim guesses continue.
//   - Audio: RAW audio requires `encoding` + `sample_rate`; CONTAINERIZED audio (e.g.
//     WebM/Opus from MediaRecorder) must OMIT both.
//   - Models/languages: `language` (default en) is supported for streaming with Nova;
//     nova-3's multilingual list includes Bengali; `language=multi` enables
//     multilingual code-switching on multilingual models.
//
// SECURITY: the permanent key NEVER leaves the server. Browsers get a temporary token
// (documented flow) or, preferably, stream through our authenticated gateway.
import {
  buildRegistry,
  normalizeLanguageCode,
  resolveRecognition,
  resolveTranslationTarget,
  resolveVoiceSessionLanguages,
} from "../shared/languageRegistry.js";

const DEFAULT_MODEL = "nova-3";
export const MULTI_LANGUAGE = "multi";

export const deepgramConfig = (env = process.env) => ({
  apiKey: env.DEEPGRAM_API_KEY || "",
  model: env.DEEPGRAM_MODEL || DEFAULT_MODEL,
  tokenTtlSeconds: Number(env.DEEPGRAM_TOKEN_TTL_SECONDS) || 30,
  restBase: env.DEEPGRAM_REST_BASE || "https://api.deepgram.com",
  wsBase: env.DEEPGRAM_WS_BASE || "wss://api.deepgram.com",
  env,
});

export { normalizeLanguageCode };

// The registry is the ONLY source of language capability; this module just exposes it in
// the shape the voice routes already use (no per-language branches here).
export const languageRegistry = (config = {}) => buildRegistry(config.env || process.env);

export const isDeepgramConfigured = (env = process.env) => Boolean(env.DEEPGRAM_API_KEY);

// LANGUAGE SUPPORT GUARD (registry-driven). Returns null when the saved language is NOT
// verified for live streaming; the caller MUST then refuse the session. No auto-detection,
// no silent substitution.
export const resolveRecognitionLanguage = (dbLanguage, config = {}) => {
  const result = resolveRecognition(dbLanguage, config.env || process.env);
  return result.ok ? result : null;
};

export const resolveVoiceSession = ({ senderLanguage, receiverLanguage, config = {} } = {}) =>
  resolveVoiceSessionLanguages({
    senderLanguage,
    receiverLanguage,
    env: config.env || process.env,
  });

export { resolveTranslationTarget };

export const UNSUPPORTED_LANGUAGE_MESSAGE =
  "Live-streaming recognition is not available for this language yet. Your language has NOT been switched.";



// Containerized browser audio (WebM/Opus from MediaRecorder) must NOT send
// encoding/sample_rate; raw PCM must send both.
export const buildListenQuery = ({
  model,
  language,
  containerized = true,
  encoding = "",
  sampleRate = 0,
  channels = 1,
  interimResults = true,
  endpointing = 300,
  utteranceEndMs = 1000,
  vadEvents = true,
  punctuate = true,
  smartFormat = true,
  keywords = [],
} = {}) => {
  const params = new URLSearchParams();
  params.set("model", model || DEFAULT_MODEL);
  if (language) params.set("language", language);
  params.set("interim_results", interimResults ? "true" : "false");
  params.set("punctuate", punctuate ? "true" : "false");
  params.set("smart_format", smartFormat ? "true" : "false");
  if (Number.isFinite(endpointing)) params.set("endpointing", String(endpointing));
  if (Number.isFinite(utteranceEndMs)) params.set("utterance_end_ms", String(utteranceEndMs));
  if (vadEvents) params.set("vad_events", "true");
  params.set("channels", String(channels || 1));
  if (!containerized) {
    // RAW audio: BOTH parameters are required for Deepgram to decode the stream.
    params.set("encoding", encoding || "linear16");
    params.set("sample_rate", String(sampleRate || 16000));
  }
  for (const keyword of keywords) params.append("keywords", keyword);
  return params.toString();
};

export const buildListenUrl = ({
  config = deepgramConfig(),
  language,
  model,
  containerized = true,
  encoding = "",
  sampleRate = 0,
  channels = 1,
} = {}) =>
  `${config.wsBase}/v1/listen?${buildListenQuery({
    model: model || config.model,
    language,
    containerized,
    encoding,
    sampleRate,
    channels,
  })}`;

// Short-lived credential (documented flow). Never returns or logs the API key.
export const createTemporaryKey = async ({
  config = deepgramConfig(),
  ttlSeconds,
  fetchImpl = fetch,
} = {}) => {
  if (!config.apiKey) return { ok: false, reason: "not_configured" };
  const ttl = Math.min(Math.max(Number(ttlSeconds) || config.tokenTtlSeconds, 5), 3600);
  try {
    const res = await fetchImpl(`${config.restBase}/v1/auth/grant`, {
      method: "POST",
      headers: {
        Authorization: `Token ${config.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ttl_seconds: ttl }),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
    if (!res.ok || !data || !data.access_token) {
      // The status is safe to expose; the body and the key never are.
      return {
        ok: false,
        reason: res.status === 403 ? "insufficient_permissions" : "grant_failed",
        status: res.status,
      };
    }
    return {
      ok: true,
      accessToken: data.access_token,
      expiresInSeconds: Number(data.expires_in) || ttl,
    };
  } catch {
    return { ok: false, reason: "grant_unreachable" };
  }
};

// Streaming client control messages (documented).
export const CONTROL = {
  KEEP_ALIVE: JSON.stringify({ type: "KeepAlive" }),
  FINALIZE: JSON.stringify({ type: "Finalize" }),
  CLOSE: JSON.stringify({ type: "CloseStream" }),
};

// Parse ONE Deepgram streaming message into the minimum we need. Deliberately
// content-free beyond the transcript string the caller asked for.
export { parseStreamMessage } from "../shared/streamMessages.js";
