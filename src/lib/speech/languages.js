// Centralized mapping: stored profile language -> speech recognition locale.
// Single source of truth for recognition locales. Keep in sync with what the
// browser recognition service actually supports.
export const SPEECH_LOCALES = {
  bn: "bn-BD",
  en: "en-US",
};

export const toSpeechLocale = (lang) =>
  typeof lang === "string"
    ? SPEECH_LOCALES[lang.trim().toLowerCase()] ?? null
    : null;

export const isSpeechLanguageSupported = (lang) => toSpeechLocale(lang) !== null;
