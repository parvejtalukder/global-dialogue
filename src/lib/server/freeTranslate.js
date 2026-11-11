// FREE, KEY-LESS TRANSLATION FALLBACK.
//
// `@vitalets/google-translate-api` talks to the (unofficial) Google translate endpoint, so
// it needs no API key and no quota account. It is used ONLY after the primary provider
// (Azure Translator) fails, and it NEVER hides that failure: if this also fails, or returns no
// text, the ORIGINAL provider error is rethrown — so retry/queue semantics, error codes and
// diagnostics behave exactly as before whenever both providers are down.
//
// Controls:
//   TRANSLATE_FREE_FALLBACK=0|off|false|no  -> never attempt the fallback (default: ENABLED)
//   globalThis.__freeTranslateStub(req)     -> replaces the network call (tests only)
//
// This module is framework-free and side-effect-free on import: the package is loaded
// lazily on first use, so a missing install can never break a build or a cold start.
const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);

// Bounded: the fallback must never hold a request (or a queue worker) open indefinitely.
export const FREE_FALLBACK_TIMEOUT_MS = 15000;

// CALLER-CONTRACT errors: an empty input or a missing target is a bug in the caller, not a
// provider outage, so a second provider must not silently paper over it.
export const NON_FALLBACK_CODES = ["translate_empty_input", "translate_missing_target"];

export const isFreeFallbackEnabled = (env = process.env) =>
  !DISABLED_VALUES.has(String(env?.TRANSLATE_FREE_FALLBACK ?? "").trim().toLowerCase());

// Should this failure be retried against the free provider?
export const shouldUseFreeFallback = ({ error, text } = {}) => {
  if (!error) return false;
  const value = typeof text === "string" ? text.trim() : "";
  if (!value) return false;
  return !NON_FALLBACK_CODES.includes(error.code);
};

// `sourceLanguage` is "auto-detect" (or empty) when the caller does not know it; the free
// endpoint calls that "auto" and only accepts lowercase codes.
export const freeSourceFor = (source) => {
  const value = String(source ?? "").trim().toLowerCase();
  return !value || value === "auto-detect" ? "auto" : value;
};
export const freeTargetFor = (target) => String(target ?? "").trim().toLowerCase();

const failure = (code, message) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

// A pending timer would keep a request (and a test process) alive, so it is always cleared.
const timed = async (fn, ms) => {
  let timer = null;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(failure("provider_timeout", "Free translation timed out.")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

let cached = null;

// Lazily resolve the package's `translate` export (ESM or CJS interop).
export const loadFreeTranslator = async () => {
  if (cached) return cached;
  let mod = null;
  try {
    mod = await import("@vitalets/google-translate-api");
  } catch {
    throw failure("free_translate_unavailable", "The free translation package is not installed.");
  }
  const fn =
    typeof mod?.translate === "function"
      ? mod.translate
      : typeof mod?.default === "function"
        ? mod.default
        : typeof mod?.default?.translate === "function"
          ? mod.default.translate
          : null;
  if (!fn) throw failure("free_translate_unavailable", "The free translator export was not found.");
  cached = fn;
  return cached;
};

// Test seam only (mirrors the client's `__apiFetchStub`): lets a suite prove the fallback
// path without a network call.
export const resetFreeTranslator = () => {
  cached = null;
};

// `translate()` answers `{ text, from, ... }`; an empty/absent text is a failure, never a
// silent "" that would overwrite a readable translation with nothing.
export const normalizeFreeOutput = (result) => {
  const value = typeof result === "string" ? result : result?.text;
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed) throw failure("provider_empty", "Free translator returned no text.");
  return trimmed;
};

export const freeTranslate = async ({ text, source, target } = {}) => {
  const to = freeTargetFor(target);
  if (!to) throw failure("translate_missing_target", "Target language is required.");
  // Trimmed like the primary provider: surrounding whitespace is never meaningful and the
  // free endpoint rejects/echoes odd whitespace.
  const request = { text: String(text ?? "").trim(), from: freeSourceFor(source), to };
  if (!request.text) throw failure("translate_empty_input", "Text is required for translation.");
  const call = async () => {
    const stub = globalThis.__freeTranslateStub;
    if (typeof stub === "function") return stub(request);
    const translate = await loadFreeTranslator();
    return translate(request.text, { from: request.from, to: request.to });
  };
  const result = await timed(call, FREE_FALLBACK_TIMEOUT_MS);
  return normalizeFreeOutput(result);
};
