import {
  outputErrorMessage,
  TRANSLATION_OUTPUT_CODES,
  validateTranslationOutput,
} from "./translationOutput.js";
import { freeTranslate, isFreeFallbackEnabled, shouldUseFreeFallback } from "./freeTranslate.js";
import { AZURE_TIMEOUT_MS, azureTranslate } from "./azureTranslate.js";
import { sameLanguage } from "./translateCodes.js";

// Failures an operator must SEE (they describe configuration or the provider's own answer), as
// opposed to a caller-contract bug. Rendered as CODES/STATUSES only - never the transcript, never
// the key, never the provider's message text.
const REPORTED_FAILURE_CODES = new Set([
  "translate_no_key",
  "translate_unauthorized",
  "translate_forbidden",
  "translate_bad_request",
  "translate_endpoint_not_found",
  "provider_gate_unavailable",
  "provider_paused",
]);

// The PRIMARY provider (Microsoft Azure Translator). It stays in charge of its own error
// classification: every failure below reaches callers with the same code the previous provider
// used, so queue pause logic (`provider_rate_limit` + `retryAfterMs`), per-language failure
// handling and the free fallback keep working unchanged.
//
// `options.mode` / `options.context` are still ACCEPTED (live/preview/final/segment callers pass
// them) and no longer influence the request: a dedicated translation engine is deterministic, so
// there is no prompt to shape and no reason to weaken a partial utterance with instructions.
const translateWithProvider = async (
  text,
  sourceLanguage,
  targetLanguage,
  options = {}
) => {
  const fail = (code, message, status) => {
    const error = new Error(message);
    error.code = code;
    if (status) error.status = status;
    return error;
  };

  if (typeof text !== "string" || !text.trim()) {
    throw fail("translate_empty_input", "Text is required for translation.");
  }

  if (
    typeof targetLanguage !== "string" ||
    !targetLanguage.trim()
  ) {
    throw fail("translate_missing_target", "Target language is required.");
  }

  const source = sourceLanguage?.trim() || "auto-detect";
  const target = targetLanguage.trim();

  // SAME-LANGUAGE SHORT-CIRCUIT. This compares language IDENTITY (`en` == `en-US`, but
  // `zh-Hans` != `zh-Hant`), not the raw strings. Asking the provider to "translate" a
  // transcript into the language it is already in can only echo it back, and an unchanged echo
  // is rejected by the output contract - which used to store a FAILED translation for any
  // reader whose tag was a regional variant of the speaker's (silently showing the original).
  if (sameLanguage(source, target)) {
    return text.trim();
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AZURE_TIMEOUT_MS);
  // A caller-provided signal (a superseded LIVE revision) must cancel the request immediately.
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener?.("abort", onExternalAbort);
  }

  try {
    const { text: translated } = await azureTranslate({
      text: text.trim(),
      source,
      target,
      signal: controller.signal,
    });

    // The SAME translation-only contract as before: an empty answer, a cut-off marker, a
    // commentary payload or an unchanged long echo is a FAILURE, never a translation.
    const validated = validateTranslationOutput(translated, {
      sourceText: text,
      finishReason: null,
      hasReasoning: false,
      source,
      target,
    });
    if (!validated.ok) {
      // Safe diagnostics only: category + length. Never the provider text.
      console.error("Azure Translator output rejected:", {
        code: validated.code,
        contentLength: typeof translated === "string" ? translated.length : 0,
      });
      throw fail(validated.code || TRANSLATION_OUTPUT_CODES.invalid, outputErrorMessage(validated.code));
    }

    return validated.text;
  } catch (error) {
    if (error && error.name === "AbortError") {
      throw fail("provider_timeout", "Translation request timed out.");
    }

    // SAFE, non-secret diagnostics for a provider/config rejection: the code, the HTTP status,
    // Azure's own numeric error code and (for a 401 with no region) the `missing_region` hint.
    // This is what makes "Azure rejected the request" visible instead of a generic failure.
    if (error && (REPORTED_FAILURE_CODES.has(error.code) || Number.isFinite(error.status))) {
      console.error("Translation provider failed:", {
        code: error.code || "provider_error",
        status: Number.isFinite(error.status) ? error.status : undefined,
        providerCode: error.providerCode || undefined,
        hint: error.hint || undefined,
        mode: options.mode || "final",
        source: source || "auto-detect",
        target,
      });
    }

    throw error;
  } finally {
    clearTimeout(timeout);
    if (external) external.removeEventListener?.("abort", onExternalAbort);
  }
};

// PUBLIC translation entry point: Azure Translator (primary) plus the FREE (key-less) Google
// fallback for provider outages.
//
// Fallback triggers: a missing key (`translate_no_key`), HTTP/transport errors, rate limits and
// an exhausted Azure quota (`provider_rate_limit`), timeouts, malformed responses, and
// rejected/empty/unusable output (`provider_empty`, `provider_truncated`,
// `provider_invalid_output`). Caller-contract errors (`translate_empty_input`,
// `translate_missing_target`) are NEVER delegated to another provider.
//
// If the fallback also fails, the ORIGINAL provider error is rethrown unchanged, so queue
// retries, `provider_rate_limit` diagnostics, per-language failure handling and the existing
// error contract all keep working. Only error CODES are logged, never content.
export const translateText = async (text, sourceLanguage, targetLanguage, options = {}) => {
  try {
    return await translateWithProvider(text, sourceLanguage, targetLanguage, options);
  } catch (error) {
    // An ABORTED attempt was cancelled by its caller (a superseded LIVE revision): never spend
    // a second provider on work nobody is waiting for.
    if (options.signal?.aborted) throw error;
    if (!isFreeFallbackEnabled() || !shouldUseFreeFallback({ error, text })) {
      throw error;
    }
    try {
      const translated = await freeTranslate({
        text,
        source: sourceLanguage,
        target: targetLanguage,
      });
      console.warn("Translation used the free fallback provider:", {
        reason: error.code || "provider_error",
        mode: options.mode || "final",
      });
      return translated;
    } catch (fallbackError) {
      console.error("Free translation fallback failed:", {
        reason: fallbackError?.code || "unknown",
      });
      // The primary failure is the authoritative one.
      throw error;
    }
  }
};
