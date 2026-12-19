// LIVE (real-time) TRANSLATION — the same provider as the batch path.
//
// WHY THIS IS NO LONGER TOKEN-STREAMING
// The previous implementation attempted an OpenRouter SSE (`stream: true`) completion and
// published every token as it arrived. Azure Translator — the provider now used by the batch
// path, the queue worker and this live path — returns ONE complete translation per request and
// has no token stream. So this module performs exactly ONE request and publishes the finished
// text as a SINGLE progressive update. It never claims token-by-token streaming, and the caller
// still persists the completed text once as a durable checkpoint.
//
// Everything the live pipeline depends on is preserved:
//   - `onDelta(delta, full)` is still invoked (once) so output is published immediately;
//   - the SAME translation-only output contract is enforced (it lives in the batch path, which
//     this module calls, so there is exactly one validation implementation);
//   - a superseded attempt (`options.signal` aborted) rejects with `translate_superseded`;
//   - the free (key-less) fallback still rescues an Azure outage.
import { SUPERSEDED_CODE, providerError, sameLanguage } from "./translateCodes.js";
import { extractDeltaContent } from "./translationOutput.js";
import { translateText } from "./translate.js";

// Parse one SSE buffer into { deltas, done, rest, reasoningChars, finishReason }.
// RETAINED as the provider-neutral event-stream helper (and unit-tested): the Azure provider does
// not stream, but if an SSE provider is ever configured again, reasoning channels must still be
// read SEPARATELY from the translation text, and a provider `finish_reason` must still be
// preserved so a token-limit cut-off can never be mistaken for a complete translation.
export const parseSseChunk = (buffer) => {
  const deltas = [];
  let done = false;
  let finishReason = null;
  let reasoningChars = 0;
  let rest = String(buffer || "");
  let index = rest.indexOf("\n\n");
  while (index !== -1) {
    const block = rest.slice(0, index);
    rest = rest.slice(index + 2);
    for (const line of block.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === "[DONE]") {
        done = true;
        continue;
      }
      try {
        const json = JSON.parse(payload);
        const choice = json?.choices?.[0];
        if (choice && (choice.finish_reason === "length" || choice.finish_reason)) {
          finishReason = choice.finish_reason;
        }
        const extracted = extractDeltaContent(choice?.delta);
        if (extracted.hasReasoning) reasoningChars += extracted.reasoningLength;
        if (extracted.content) deltas.push(extracted.content);
      } catch {
        // Unparsable keep-alive/comment blocks are ignored.
      }
    }
    index = rest.indexOf("\n\n");
  }
  return { deltas, done, rest, reasoningChars, finishReason };
};

export const validateStreamRequest = (text, sourceLanguage, targetLanguage) => {
  if (typeof text !== "string" || !text.trim()) return { ok: false, code: "translate_empty_input" };
  if (typeof targetLanguage !== "string" || !targetLanguage.trim()) {
    return { ok: false, code: "translate_missing_target" };
  }
  const source = String(sourceLanguage || "").trim() || "auto-detect";
  const target = String(targetLanguage).trim();
  // Language IDENTITY, not raw string equality: `en` and `en-US` are the same language, while
  // `zh-Hans`/`zh-Hant` are not (see translateCodes.js#sameLanguage). The raw comparison marked a
  // regional variant as "different", so the provider was asked to translate a language into
  // itself and the echoed answer was rejected by the output contract.
  return { ok: true, source, target, sameLanguage: sameLanguage(source, target) };
};

// ONE provider request per attempt. `onDelta(delta, full)` is invoked ONCE with the finished
// translation so the caller can publish it immediately; the resolved value is that same complete
// translation, which the caller persists ONCE as a durable checkpoint.
//
// The batch path is called deliberately instead of calling Azure directly: it owns the request,
// the output contract and the free fallback, so the live path cannot drift from it.
export const translateTextStream = async (text, sourceLanguage, targetLanguage, options = {}) => {
  const valid = validateStreamRequest(text, sourceLanguage, targetLanguage);
  if (!valid.ok) throw providerError(valid.code, "Text and target language are required.");
  if (valid.sameLanguage) return text.trim();

  const { onDelta } = options;
  try {
    const translated = await translateText(text, valid.source, valid.target, {
      mode: options.mode,
      context: options.context,
      // The caller aborts a superseded attempt; the batch path forwards this to the request.
      signal: options.signal,
    });
    if (typeof onDelta === "function") onDelta(translated, translated);
    return translated;
  } catch (error) {
    // A superseded attempt is not a failure: the caller must not commit it and must not report
    // a provider error either.
    if (options.signal?.aborted) {
      throw providerError(SUPERSEDED_CODE, "Translation attempt was superseded.");
    }
    throw error;
  }
};
