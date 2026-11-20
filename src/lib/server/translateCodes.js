// Shared provider error codes (kept separate so both the batch and the streaming
// translation paths agree without a circular import).
export const STREAM_UNSUPPORTED_CODE = "provider_stream_unsupported";
export const SUPERSEDED_CODE = "translate_superseded";

export const providerError = (code, message, status) => {
  const error = new Error(message);
  error.code = code;
  if (status) error.status = status;
  return error;
};

// ---- LANGUAGE IDENTITY ----------------------------------------------------------------
//
// A language tag is `language[-Script][-REGION]` (`en`, `bn`, `en-US`, `zh-Hans`, `sr-Latn`).
// Two tags describe the SAME language when their primary subtag matches AND their scripts do
// not contradict each other (a missing script is a wildcard). This matters more than it looks:
//
//   `en` vs `en-US`      -> SAME language (a reader asking for `en-US` is already served by an
//                           English transcript; asking Azure to "translate" it can only echo)
//   `zh-Hans`/`zh-Hant`  -> DIFFERENT (a Chinese reader must never accept the other script)
//   `sr-Latn`/`sr-Cyrl`  -> DIFFERENT
//
// Comparing the RAW strings (the previous behaviour) made `en` and `en-US` "different", so the
// provider was asked to translate English into English. Azure echoes the text, the output
// contract rejects an unchanged echo as `provider_invalid_output`, the translation is stored as
// FAILED, and the reader silently falls back to the original language.
const SCRIPT_TAG = /^[a-z]{4}$/i;

export const languageParts = (code) => {
  const tag = String(code ?? "")
    .trim()
    .replace(/_/g, "-")
    .toLowerCase();
  if (!tag) return { language: "", script: null, tag: "" };
  const [language = "", ...rest] = tag.split("-");
  const script = rest.find((part) => SCRIPT_TAG.test(part)) || null;
  return { language, script, tag };
};

// Primary subtag only ("en-US" -> "en"). Used for room/reader comparisons.
export const baseLanguage = (code) => languageParts(code).language;

export const sameLanguage = (left, right) => {
  const a = languageParts(left);
  const b = languageParts(right);
  if (!a.language || !b.language) return false;
  if (a.language !== b.language) return false;
  // A script-less tag matches either script (it cannot contradict).
  if (a.script && b.script) return a.script === b.script;
  return true;
};

// ---- PROVIDER HTTP STATUS -------------------------------------------------------------
//
// Azure answers a rejected request with a specific HTTP status (and its own numeric
// `error.code`) and the old code collapsed ALL of them into `provider_http`, which made
// "Azure rejected this" indistinguishable from "the endpoint was unreachable". These are the
// actionable ones; anything else stays `provider_http` so existing handling is unchanged.
export const PROVIDER_STATUS_CODES = {
  400: "translate_bad_request", // malformed request / unsupported language code
  401: "translate_unauthorized", // bad key, or a REGIONAL key without its region header
  403: "translate_forbidden", // quota exhausted / resource disabled
  404: "translate_endpoint_not_found", // wrong AZURE_TRANSLATOR_ENDPOINT
};

export const providerStatusCode = (status) => PROVIDER_STATUS_CODES[Number(status) || 0] || null;

