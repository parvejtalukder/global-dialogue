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
// Canonical implementation lives in the shared module so the caption/reader path and the
// translator apply the SAME `en` == `en-US` rule. Re-exported here so existing server
// callers keep importing from this file.
export { baseLanguage, languageParts, sameLanguage } from "../shared/language.js";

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

