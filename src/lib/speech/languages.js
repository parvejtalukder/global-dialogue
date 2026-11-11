// Centralized mapping: stored profile language -> browser recognition locale.
// Recognition language ALWAYS comes from the authenticated user's saved DB language; this
// map only expresses it as a BCP-47 locale for SpeechRecognition. A locale the browser does
// not support surfaces as a distinct `language-not-supported` error — no silent fallback to
// English, and no promise that every browser supports every locale.
export const SPEECH_LOCALES = {
  bn: "bn-BD",
  en: "en-US",
  hi: "hi-IN",
  ur: "ur-PK",
  ar: "ar-SA",
  fa: "fa-IR",
  he: "he-IL",
  tr: "tr-TR",
  ru: "ru-RU",
  uk: "uk-UA",
  pl: "pl-PL",
  cs: "cs-CZ",
  sk: "sk-SK",
  sl: "sl-SI",
  hr: "hr-HR",
  sr: "sr-RS",
  bs: "bs-BA",
  bg: "bg-BG",
  ro: "ro-RO",
  hu: "hu-HU",
  el: "el-GR",
  de: "de-DE",
  nl: "nl-NL",
  da: "da-DK",
  sv: "sv-SE",
  no: "nb-NO",
  fi: "fi-FI",
  et: "et-EE",
  lv: "lv-LV",
  lt: "lt-LT",
  fr: "fr-FR",
  es: "es-ES",
  pt: "pt-BR",
  it: "it-IT",
  ca: "ca-ES",
  gl: "gl-ES",
  id: "id-ID",
  ms: "ms-MY",
  vi: "vi-VN",
  th: "th-TH",
  ja: "ja-JP",
  ko: "ko-KR",
  zh: "zh-CN",
  gu: "gu-IN",
  kn: "kn-IN",
  ml: "ml-IN",
  mr: "mr-IN",
  ta: "ta-IN",
  te: "te-IN",
  ne: "ne-NP",
  af: "af-ZA",
};

// A regional code the map does not list is passed through unchanged (never translated to
// English); anything that is not a plausible language tag yields null so the UI can ask the
// user to set a profile language.
export const toSpeechLocale = (lang) => {
  if (typeof lang !== "string") return null;
  const code = lang.trim().toLowerCase().replace(/_/g, "-");
  if (!code) return null;
  if (SPEECH_LOCALES[code]) return SPEECH_LOCALES[code];
  const base = code.split("-")[0];
  if (SPEECH_LOCALES[base]) return SPEECH_LOCALES[base];
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(code) ? code : null;
};

export const isSpeechLanguageSupported = (lang) => toSpeechLocale(lang) !== null;

