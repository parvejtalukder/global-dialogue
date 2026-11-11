// CENTRALIZED, SERVER-AUTHORITATIVE LANGUAGE CAPABILITY REGISTRY.
//
// SINGLE source of truth for: profile language code, Deepgram STREAMING language code +
// compatible streaming model(s), the translation identifier, and the VERIFIED support
// status with an actionable reason when unsupported. No other module may branch on
// individual languages â€” callers use resolveRecognition / resolveTranslationTarget.
//
// ---------------------------------------------------------------------------------------
// PRODUCT DECISION STILL MISSING (must be answered by the product owner):
//   The app is described as serving "20+ languages", but NO canonical list exists in this
//   repository (the only enumerations were the browser-SR locales {bn, en} and ad-hoc
//   `|| "en"` fallbacks). `PROJECT_LANGUAGE_LIST` is therefore `null`. Until that list is
//   supplied, every language whose STREAMING support is not verified below is REFUSED with
//   an actionable reason â€” never guessed, auto-detected or switched to English.
// ---------------------------------------------------------------------------------------
//
// VERIFIED SOURCE (official Deepgram documentation, read 2026-11-08):
//   https://developers.deepgram.com/docs/nova-3-language-prompting
//   "Pre-recorded  Streaming:Nova" â€¦ "Nova-3 multilingual (`model=nova-3&language=multi`)
//   transcribes 55 languages with one model", followed by a code table. Codes copied from
//   that table are marked `streamingVerified: true`. The fetched table was TRUNCATED after
//   "Latvian", so codes beyond it are marked unverified instead of assumed.

export const REGISTRY_SOURCE = {
  doc: "https://developers.deepgram.com/docs/nova-3-language-prompting",
  statement:
    "Nova-3 multilingual (model=nova-3&language=multi) transcribes 55 languages; supported for Streaming:Nova",
  readOn: "2026-11-08",
  truncatedAfter: "Latvian (lv) â€” remaining rows were not readable in the fetched page",
};

// Canonical product list. `null` = NOT YET DECIDED (see the note above).
export const PROJECT_LANGUAGE_LIST = null;

// Verified streaming codes (verbatim from the documented Nova-3 multilingual table).
const NOVA3_VERIFIED = [
  ["af", "Afrikaans"],
  ["ar", "Arabic"],
  ["be", "Belarusian"],
  ["bn", "Bengali"],
  ["bs", "Bosnian"],
  ["bg", "Bulgarian"],
  ["ca", "Catalan"],
  ["zh-HK", "Chinese (Cantonese, Traditional)"],
  ["zh", "Chinese (Mandarin, Simplified)"],
  ["zh-CN", "Chinese (Mandarin, Simplified)"],
  ["zh-Hans", "Chinese (Mandarin, Simplified)"],
  ["hr", "Croatian"],
  ["cs", "Czech"],
  ["da", "Danish"],
  ["nl", "Dutch"],
  ["en", "English"],
  ["en-US", "English (US)"],
  ["en-GB", "English (UK)"],
  ["en-AU", "English (Australia)"],
  ["en-NZ", "English (New Zealand)"],
  ["en-IN", "English (India)"],
  ["en-CA", "English (Canada)"],
  ["et", "Estonian"],
  ["fi", "Finnish"],
  ["nl-BE", "Flemish"],
  ["fr", "French"],
  ["gl", "Galician"],
  ["de", "German"],
  ["el", "Greek"],
  ["gu", "Gujarati"],
  ["he", "Hebrew"],
  ["hi", "Hindi"],
  ["hu", "Hungarian"],
  ["id", "Indonesian"],
  ["it", "Italian"],
  ["ja", "Japanese"],
  ["kn", "Kannada"],
  ["ko", "Korean"],
];

// Codes whose STREAMING support could NOT be verified verbatim. Refused (never substituted)
// until confirmed or explicitly listed in the product's canonical language list.
const UNVERIFIED_CODES = [
  "lv", "lt", "ms", "mr", "no", "fa", "pl", "pt", "ro", "ru", "sr",
  "sk", "sl", "es", "sv", "ta", "te", "th", "tr", "uk", "ur", "vi",
];
export const normalizeLanguageCode = (value) =>
  String(value || "").trim().toLowerCase().replace(/_/g, "-").slice(0, 12);

// Base language of a (possibly regional) code: `en-GB` -> `en`.
export const baseLanguageCode = (value) => normalizeLanguageCode(value).split("-")[0];
const ENTRY = (code, name, verified) => ({
  code,
  name,
  translation: { id: code, promptName: name },
  streaming: verified
    ? { verified: true, models: ["nova-3"], source: REGISTRY_SOURCE.doc }
    : {
        verified: false,
        models: [],
        reason:
          "Live-streaming support for this language is not verified in the official streaming language table, so voice input is refused rather than guessed. Supply the product's canonical language list or confirm the code in Deepgram's documentation.",
      },
  status: verified ? "supported" : "unverified",
});

export const LANGUAGE_REGISTRY = (() => {
  const registry = {};
  // Keys are NORMALIZED so `zh-HK`/`EN-IN` resolve exactly; an unlisted regional code falls
  // back to its verified base language (see lookupLanguage).
  for (const [code, name] of NOVA3_VERIFIED) {
    const key = normalizeLanguageCode(code);
    registry[key] = ENTRY(key, name, true);
  }
  for (const code of UNVERIFIED_CODES) {
    const key = normalizeLanguageCode(code);
    registry[key] = ENTRY(key, code.toUpperCase(), false);
  }
  return registry;
})();



// Extensible override: operators can add/correct entries with DEEPGRAM_LANGUAGE_MAP, e.g.
// {"pt":{"name":"Portuguese","models":["nova-3"],"verified":true}} â€” no code change needed.
export const applyLanguageOverrides = (registry, rawOverride) => {
  if (!rawOverride) return registry;
  let parsed = null;
  try {
    parsed = JSON.parse(rawOverride);
  } catch {
    return registry;
  }
  if (!parsed || typeof parsed !== "object") return registry;
  const next = { ...registry };
  for (const [rawCode, value] of Object.entries(parsed)) {
    const code = normalizeLanguageCode(rawCode);
    if (!code || !value || typeof value !== "object") continue;
    const name = String(value.name || (next[code] && next[code].name) || code);
    const models = Array.isArray(value.models)
      ? value.models
      : value.model
      ? [String(value.model)]
      : ["nova-3"];
    const verified = value.verified !== false;
    next[code] = {
      code,
      name,
      translation: { id: String(value.translation || code), promptName: name },
      streaming: {
        verified,
        models: verified ? models : [],
        source: value.source || "DEEPGRAM_LANGUAGE_MAP",
        ...(verified ? {} : { reason: value.reason || "Marked unverified by DEEPGRAM_LANGUAGE_MAP." }),
      },
      status: verified ? "supported" : "unverified",
    };
  }
  return next;
};

export const UNKNOWN_LANGUAGE_REASON =
  "This language is not present in the language capability registry, so voice input is refused. Nothing is auto-detected and your language is not switched.";
export const MISSING_LANGUAGE_REASON =
  "No language is saved on this profile. Set your language in your profile before using voice input.";
export const UNSUPPORTED_RECOGNITION_REASON =
  "Live-streaming recognition is not available for this language (the provider's verified streaming language list does not include it). Your language was NOT changed.";
export const UNSUPPORTED_TARGET_REASON =
  "The receiver's saved language is unavailable for translation, so the session was refused instead of translating into a language they cannot read.";

export const buildRegistry = (env = process.env) =>
  applyLanguageOverrides(LANGUAGE_REGISTRY, env.DEEPGRAM_LANGUAGE_MAP);

export const lookupLanguage = (code, env = process.env) => {
  const registry = buildRegistry(env);
  const normalized = normalizeLanguageCode(code);
  if (!normalized) return null;
  return registry[normalized] || registry[baseLanguageCode(normalized)] || null;
};


// RECOGNITION uses the AUTHENTICATED SENDER's saved language.
export const resolveRecognition = (senderLanguage, env = process.env) => {
  const normalized = normalizeLanguageCode(senderLanguage);
  if (!normalized) {
    return { ok: false, code: "missing_language", reason: MISSING_LANGUAGE_REASON, requested: "" };
  }
  const entry = lookupLanguage(normalized, env);
  if (!entry) {
    return { ok: false, code: "unknown_language", reason: UNKNOWN_LANGUAGE_REASON, requested: normalized };
  }
  if (!entry.streaming.verified || entry.streaming.models.length === 0) {
    return {
      ok: false,
      code: "unsupported_language",
      reason: entry.streaming.reason || UNSUPPORTED_RECOGNITION_REASON,
      requested: normalized,
      name: entry.name,
    };
  }
  return {
    ok: true,
    requested: normalized,
    // The code AS DOCUMENTED for this language (e.g. `en-IN`) is passed unchanged.
    language: normalizeLanguageCode(entry.code),
    model: entry.streaming.models[0],
    models: entry.streaming.models,
    name: entry.name,
    verified: true,
  };
};

// TRANSLATION uses the RECEIVER's saved language.
export const resolveTranslationTarget = (receiverLanguage, env = process.env) => {
  const normalized = normalizeLanguageCode(receiverLanguage);
  if (!normalized) {
    return { ok: false, code: "missing_receiver_language", reason: MISSING_LANGUAGE_REASON, requested: "" };
  }
  const entry = lookupLanguage(normalized, env);
  if (!entry) {
    return { ok: false, code: "unknown_target_language", reason: UNSUPPORTED_TARGET_REASON, requested: normalized };
  }
  // Translation needs only an identifier + prompt name: recognition support is NOT required.
  return {
    ok: true,
    requested: normalized,
    id: entry.translation.id,
    promptName: entry.translation.promptName,
    name: entry.name,
  };
};

// The explicit session decision used by the voice routes (never silent).
export const resolveVoiceSessionLanguages = ({ senderLanguage, receiverLanguage, env = process.env } = {}) => {
  const recognition = resolveRecognition(senderLanguage, env);
  if (!recognition.ok) return { ok: false, scope: "recognition", ...recognition };
  const target = resolveTranslationTarget(receiverLanguage, env);
  if (!target.ok) return { ok: false, scope: "translation", ...target };
  return {
    ok: true,
    recognition: {
      language: recognition.language,
      model: recognition.model,
      models: recognition.models,
      name: recognition.name,
    },
    targetLanguage: target.id,
    targetName: target.promptName,
    sourceLanguage: recognition.requested,
  };
};

// Distinct-target dedup for future GROUP reuse: ONE translation per target language.
export const distinctTargetLanguages = (receiverLanguages = [], env = process.env) => {
  const seen = new Map();
  for (const value of receiverLanguages) {
    const resolved = resolveTranslationTarget(value, env);
    if (!resolved.ok) continue;
    if (!seen.has(resolved.id)) seen.set(resolved.id, resolved);
  }
  return [...seen.values()];
};

export const listSupportedStreamingLanguages = (env = process.env) =>
  Object.values(buildRegistry(env))
    .filter((entry) => entry.streaming.verified && entry.streaming.models.length > 0)
    .map((entry) => entry.code)
    .sort();

export const listUnsupportedLanguages = (env = process.env) =>
  Object.values(buildRegistry(env))
    .filter((entry) => !entry.streaming.verified)
    .map((entry) => ({ code: entry.code, reason: entry.streaming.reason }))
    .sort((a, b) => a.code.localeCompare(b.code));

