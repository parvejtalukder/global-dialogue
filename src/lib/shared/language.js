// Language identity shared by the server translator and the client caption/reader path.
//
// A language tag is `language[-Script][-REGION]` (`en`, `bn`, `en-US`, `zh-Hans`).
// Two tags describe the SAME language when their primary subtag matches AND their
// scripts do not contradict each other (a missing script is a wildcard):
//   `en` vs `en-US`      -> SAME
//   `zh-Hans`/`zh-Hant`  -> DIFFERENT
//   `sr-Latn`/`sr-Cyrl`  -> DIFFERENT

const SCRIPT_TAG = /^[a-z]{4}$/i;

export const normalizeLanguage = (value) =>
  typeof value === "string" ? value.trim().toLowerCase().replace(/_/g, "-") : "";

export const languageParts = (code) => {
  const tag = normalizeLanguage(code);
  if (!tag) return { language: "", script: null, tag: "" };
  const [language = "", ...rest] = tag.split("-");
  const script = rest.find((part) => SCRIPT_TAG.test(part)) || null;
  return { language, script, tag };
};

export const baseLanguage = (code) => languageParts(code).language;

export const sameLanguage = (left, right) => {
  const a = languageParts(left);
  const b = languageParts(right);
  if (!a.language || !b.language) return false;
  if (a.language !== b.language) return false;
  if (a.script && b.script) return a.script === b.script;
  return true;
};

// Accept ISO 639-1/2 plus optional script/region subtags (`en`, `bn`, `en-us`, `zh-hans`).
export const isValidLanguageCode = (value) =>
  /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/.test(normalizeLanguage(value));
