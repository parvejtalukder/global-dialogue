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

// BATCHED TRANSLATION — ONE provider request for MANY target languages.
//
// A 50-person Virtual Show has up to ~20 distinct reading languages per room. Asking the provider
// once per language (the old behaviour) multiplied both latency and cost. Azure Translator v3
// accepts repeated `to=` parameters in a single request, so this function:
//
//   1. short-circuits every target that is already the source language (no provider round-trip),
//   2. sends ONE request carrying every remaining target,
//   3. validates EACH returned text with the same output contract as the single call, and
//   4. isolates failures per language: one empty/unusable answer never fails the others.
//
// Return shape: `{ translations: { lang: text }, failures: { lang: { code, message } } }`.
// Caller-contract errors (empty text / no target) still THROW, exactly like `translateText`.
const languageKey = (value) => String(value ?? "").trim().toLowerCase();
const languageFailure = (code, message) => ({
  code: code || "translate_error",
  message: message || "Translation failed.",
});

export const translateMany = async (text, sourceLanguage, targetLanguages, options = {}) => {
  const fail = (code, message) => {
    const error = new Error(message);
    error.code = code;
    return error;
  };

  if (typeof text !== "string" || !text.trim()) {
    throw fail("translate_empty_input", "Text is required for translation.");
  }
  const requested = (Array.isArray(targetLanguages) ? targetLanguages : [targetLanguages])
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean);
  const targets = [...new Set(requested.map(languageKey))];
  if (targets.length === 0) {
    throw fail("translate_missing_target", "Target language is required.");
  }

  const source = sourceLanguage?.trim() || "auto-detect";
  const body = text.trim();
  const results = { translations: {}, failures: {} };

  // Validation is the SAME contract the single-language path uses.
  const record = (target, translated) => {
    const validated = validateTranslationOutput(translated, {
      sourceText: text,
      finishReason: null,
      hasReasoning: false,
      source,
      target,
    });
    if (!validated.ok) {
      results.failures[target] = languageFailure(
        validated.code || TRANSLATION_OUTPUT_CODES.invalid,
        outputErrorMessage(validated.code)
      );
      return false;
    }
    results.translations[target] = validated.text;
    return true;
  };

  // SAME-LANGUAGE SHORT-CIRCUIT: `en` -> `en-US` needs no provider (and would be rejected as an
  // unchanged echo by the output contract).
  const pending = [];
  for (const target of targets) {
    if (sameLanguage(source, target)) {
      results.translations[target] = body;
    } else {
      pending.push(target);
    }
  }
  if (pending.length === 0) return results;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), AZURE_TIMEOUT_MS);
  const external = options.signal;
  const onExternalAbort = () => controller.abort();
  if (external) {
    if (external.aborted) controller.abort();
    else external.addEventListener?.("abort", onExternalAbort);
  }

  try {
    let batch = null;
    try {
      batch = await azureTranslate({
        text: body,
        source,
        targets: pending,
        signal: controller.signal,
      });
    } catch (error) {
      if (error && error.name === "AbortError") {
        throw fail("provider_timeout", "Translation request timed out.");
      }
      if (options.signal?.aborted) throw error;
      // The WHOLE request failed (outage, rate limit, rejected key): fall back per language. The
      // free provider has no batch endpoint, and a failure of the primary stays authoritative.
      if (error && (REPORTED_FAILURE_CODES.has(error.code) || Number.isFinite(error.status))) {
        console.error("Translation provider failed:", {
          code: error.code || "provider_error",
          status: Number.isFinite(error.status) ? error.status : undefined,
          providerCode: error.providerCode || undefined,
          hint: error.hint || undefined,
          mode: options.mode || "final",
          source: source || "auto-detect",
          targets: pending.length,
        });
      }
      for (const target of pending) {
        if (!isFreeFallbackEnabled() || !shouldUseFreeFallback({ error, text })) {
          results.failures[target] = languageFailure(error?.code, error?.message);
          continue;
        }
        try {
          const translated = await freeTranslate({ text, source: sourceLanguage, target });
          record(target, translated);
        } catch {
          results.failures[target] = languageFailure(error?.code, error?.message);
        }
      }
      return results;
    }

    const byLanguage = batch?.byLanguage || {};
    for (const target of pending) {
      const translated = byLanguage[languageKey(target)];
      if (typeof translated !== "string" || !translated.trim()) {
        results.failures[target] = languageFailure(
          "provider_empty",
          "Translation provider returned an empty result."
        );
        continue;
      }
      record(target, translated);
    }
    return results;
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
