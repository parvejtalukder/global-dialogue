import {
  outputErrorMessage,
  TRANSLATION_OUTPUT_CODES,
  validateTranslationOutput,
} from "./translationOutput.js";
import { freeTranslate, isFreeFallbackEnabled, shouldUseFreeFallback } from "./freeTranslate.js";
import { AZURE_TIMEOUT_MS, azureTranslate } from "./azureTranslate.js";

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

  if (source.toLowerCase() === target.toLowerCase()) {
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
