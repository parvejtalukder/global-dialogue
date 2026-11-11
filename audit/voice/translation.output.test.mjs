// TRANSLATION-ONLY OUTPUT: contract, provider parsing and "HTTP 200 is not a translation".
//
// Run: node --test audit/voice/translation.output.test.mjs
// (These server modules use relative imports only, so no alias loader is needed.)
//
// The FREE fallback (Google) is disabled ON PURPOSE: this suite asserts the provider's OWN
// rejection of unusable output, which is only observable when nothing else may run instead.
import test from "node:test";
import assert from "node:assert/strict";

process.env.TRANSLATE_FREE_FALLBACK = "0";

import {
  extractMessageContent,
  TRANSLATION_OUTPUT_CODES,
  validateTranslationOutput,
} from "../../src/lib/server/translationOutput.js";
import { parseSseChunk, translateTextStream } from "../../src/lib/server/translateStream.js";
import { translateText } from "../../src/lib/server/translate.js";

const BENGALI = "আমি ভালো আছি, কাল দেখা হবে।";
const ANALYSIS = "Analyze the Request:\nThe user asks to translate a Bengali sentence into English.";

const withFetch = async (impl, run) => {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  process.env.AZURE_TRANSLATOR_KEY_1 = "test-key-not-a-credential";
  process.env.AZURE_TRANSLATOR_KEY_2 = "";
  try {
    return await run();
  } finally {
    globalThis.fetch = original;
  }
};

const jsonResponse = (payload, { status = 200 } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  text: async () => JSON.stringify(payload),
});

// Azure Translator success shape: [{ detectedLanguage, translations: [{ text, to }] }].
const azureResponse = (text, { to = "en", status = 200 } = {}) =>
  jsonResponse([{ detectedLanguage: { language: "bn", score: 1 }, translations: [{ text, to }] }], {
    status,
  });

const sseData = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

// ---- 1. reasoning is separated, never merged --------------------------------------
test("T1: provider reasoning fields are read separately and never merged into content", () => {
  const extracted = extractMessageContent({
    content: BENGALI,
    reasoning: "The user asks for a translation.",
    reasoning_content: "more reasoning",
    thinking: "thinking",
  });
  assert.equal(extracted.content, BENGALI);
  assert.equal(extracted.hasReasoning, true);
  assert.ok(!extracted.content.includes("reasoning"), "reasoning never reaches the text");
  assert.deepEqual(extractMessageContent({ content: BENGALI }), {
    content: BENGALI,
    hasReasoning: false,
    reasoningLength: 0,
  });
});

// ---- 2. ordinary messages containing "analysis" are NOT rejected -------------------
test("T2: ordinary translations containing words like 'analysis' pass validation", () => {
  const legit = [
    "My analysis of the request was wrong, let me re-check it.",
    "The analysis of the message data is finished, sir.",
    "Let me know how the plan works for tomorrow.",
    "Analytics is my favourite subject, and analysis helps me.",
    "The user asks many questions, so please answer them.",
    "I wrote the translation myself, and it is correct.",
    "ভাই, এই analysis টা কাজে লাগবে, ধন্যবাদ।",
    "OK",
    "আমি ভালো আছি।",
  ];
  for (const text of legit) {
    const result = validateTranslationOutput(text, {
      sourceText: "Hello there, this is a completely different source sentence.",
      source: "en",
      target: "bn",
    });
    assert.equal(result.ok, true, `legitimate output rejected: ${text}`);
    assert.equal(result.text, text.trim());
  }
});

// ---- 3. commentary/preamble is a FAILURE (never stripped, never presented) ---------
test("T3: commentary instead of a translation fails with a safe reasoning-leak code", () => {
  const leaks = [
    ANALYSIS,
    "Analysis:\n- Source: bn\n- Target: en\n- Tone: neutral",
    "Let me translate this for you.",
    "The user asks the assistant to translate a sentence.",
    "Here's the translation: আমি ভালো আছি।",
    "Target language: English\nMessage:\nআমি ভালো আছি।",
    "As an AI assistant, I cannot translate this.",
    "Translation of the following message into English: আমি ভালো আছি।",
  ];
  for (const text of leaks) {
    const result = validateTranslationOutput(text, {
      sourceText: "আমি ভালো আছি।",
      source: "bn",
      target: "en",
    });
    assert.equal(result.ok, false, `commentary accepted as a translation: ${text}`);
    assert.equal(result.code, TRANSLATION_OUTPUT_CODES.reasoningLeak);
  }
});
// ---- 4. truncation is a FAILURE ----------------------------------------------------
test("T4: truncated or malformed output is detected instead of being finalized", () => {
  assert.equal(
    validateTranslationOutput(BENGALI, { finishReason: "length" }).code,
    TRANSLATION_OUTPUT_CODES.truncated
  );
  assert.equal(
    validateTranslationOutput("আমি ভালো আছি [truncated]").code,
    TRANSLATION_OUTPUT_CODES.truncated
  );
  assert.equal(validateTranslationOutput("   ", {}).code, TRANSLATION_OUTPUT_CODES.empty);
  assert.equal(validateTranslationOutput(null, {}).code, TRANSLATION_OUTPUT_CODES.empty);
});

// ---- 5. the ONLY recoverable shape is an explicitly labelled translation -----------
test("T5: only an explicitly labelled translation after a labelled analysis is recovered", () => {
  const recovered = validateTranslationOutput(
    "Analysis:\nThe source is Bengali.\n\nTranslation:\nI am well.",
    { hasReasoning: true }
  );
  assert.equal(recovered.ok, true);
  assert.equal(recovered.text, "I am well.");
  assert.equal(recovered.recovered, true);

  // A labelled analysis whose translation section is missing/empty is still a failure.
  const missing = validateTranslationOutput("Analysis:\nThe source is Bengali, and here is why.", {});
  assert.equal(missing.ok, false);
  assert.equal(missing.code, TRANSLATION_OUTPUT_CODES.reasoningLeak);
  const empty = validateTranslationOutput("Analysis:\nThe source is Bengali.\n\nTranslation:\n", {});
  assert.equal(empty.ok, false);
});

// ---- 6. echo detection is bounded so short real translations are safe --------------
test("T6: an unchanged long echo is rejected while short identical strings are allowed", () => {
  const source = "Please send me the updated report before the meeting tomorrow.";
  assert.equal(
    validateTranslationOutput(source, { sourceText: source, source: "en", target: "bn" }).code,
    TRANSLATION_OUTPUT_CODES.invalid
  );
  assert.equal(validateTranslationOutput("OK", { sourceText: "OK", source: "en", target: "bn" }).ok, true);
});


// ---- 7. batch path: HTTP 200 with commentary is NOT a successful translation -------
const attempt = async (run) => {
  try {
    return { value: await run(), error: null };
  } catch (error) {
    return { value: null, error };
  }
};

test("T7: the batch path rejects commentary/reasoning/truncation even on HTTP 200", async () => {
  const commentary = await withFetch(
    async () => azureResponse(ANALYSIS),
    () => attempt(() => translateText("আমি ভালো আছি।", "bn", "en", { mode: "final" }))
  );
  assert.equal(commentary.value, null, "HTTP 200 with commentary must not produce a translation");
  assert.equal(commentary.error.code, TRANSLATION_OUTPUT_CODES.reasoningLeak);

  const truncated = await withFetch(
    async () => azureResponse("I am well and [truncated]"),
    () => attempt(() => translateText("আমি ভালো আছি।", "bn", "en", { mode: "final" }))
  );
  assert.equal(truncated.error.code, TRANSLATION_OUTPUT_CODES.truncated);

  const blank = await withFetch(
    async () => azureResponse("   "),
    () => attempt(() => translateText("আমি ভালো আছি।", "bn", "en", { mode: "final" }))
  );
  assert.equal(blank.error.code, TRANSLATION_OUTPUT_CODES.empty);
});

test("T8: the batch path returns the translation and rejects an untranslated echo", async () => {
  const translated = await withFetch(
    async () => azureResponse(BENGALI, { to: "bn" }),
    () => translateText("I am well.", "en", "bn")
  );
  assert.equal(translated, BENGALI);

  // A provider that hands the SOURCE back unchanged (distinct languages, substantial length) is
  // not a translation. The guard that protected the prompt-based provider still protects Azure.
  const long = "The meeting is confirmed for tomorrow at five in the afternoon.";
  const { error } = await withFetch(
    async () => azureResponse(long, { to: "bn" }),
    () => attempt(() => translateText(long, "en", "bn"))
  );
  assert.equal(error.code, TRANSLATION_OUTPUT_CODES.invalid);
});

// ---- 8. streaming path: reasoning never streamed, truncation never accepted ---------
test("T9: SSE parsing separates reasoning from content and preserves finish_reason", () => {
  const parsed = parseSseChunk(
    sseData({ choices: [{ delta: { reasoning: "Analyze the Request: ..." }, finish_reason: null }] }) +
      sseData({ choices: [{ delta: { content: "I am " }, finish_reason: null }] }) +
      sseData({ choices: [{ delta: { content: "well." }, finish_reason: "length" }] }) +
      "data: [DONE]\n\n"
  );
  assert.deepEqual(parsed.deltas, ["I am ", "well."]);
  assert.equal(parsed.finishReason, "length");
  assert.ok(parsed.reasoningChars > 0, "reasoning was counted");
  assert.ok(!parsed.deltas.join("").includes("Analyze"), "reasoning never enters the streamed text");
  assert.equal(parsed.done, true);
});

test("T10: the live path never publishes commentary — a rejected answer publishes nothing", async () => {
  const published = [];
  const { error } = await withFetch(
    async () => azureResponse(ANALYSIS),
    () =>
      attempt(() =>
        translateTextStream("আমি ভালো আছি।", "bn", "en", {
          mode: "live",
          onDelta: (_delta, full) => published.push(full),
        })
      )
  );
  assert.ok(error, "commentary must not resolve as a translation");
  assert.equal(error.code, TRANSLATION_OUTPUT_CODES.reasoningLeak);
  assert.deepEqual(published, [], "a rejected answer publishes NOTHING (no partial leak)");
});

test("T11: a healthy live attempt resolves and publishes the finished translation exactly once", async () => {
  const published = [];
  const text = await withFetch(
    async () => azureResponse("I am well."),
    () =>
      translateTextStream("আমি ভালো আছি।", "bn", "en", {
        mode: "live",
        onDelta: (_delta, full) => published.push(full),
      })
  );
  assert.equal(text, "I am well.");
  assert.deepEqual(published, ["I am well."], "the finished translation is published once");
});

// ---- 9. the live path is a SINGLE Azure request, never a faked token stream ---------
test("T12: the live path makes exactly ONE provider request and publishes ONE update", async () => {
  let requests = 0;
  const published = [];
  const text = await withFetch(
    async () => {
      requests += 1;
      return azureResponse("I am well.");
    },
    () =>
      translateTextStream("আমি ভালো আছি।", "bn", "en", {
        mode: "final",
        onDelta: (_delta, full) => published.push(full),
      })
  );
  assert.equal(requests, 1, "Azure returns one complete answer: exactly one request per attempt");
  assert.equal(text, "I am well.");
  assert.equal(published.length, 1, "one progressive update with the whole text, never a fake token stream");
});

