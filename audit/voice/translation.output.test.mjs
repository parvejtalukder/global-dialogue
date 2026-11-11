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
  process.env.OPENROUTER_API_KEY = "test-key-not-a-credential";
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

const sseResponse = (blocks, { status = 200 } = {}) => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const block of blocks) controller.enqueue(encoder.encode(block));
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? "text/event-stream" : null) },
    body,
  };
};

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
    async () => jsonResponse({ choices: [{ message: { content: ANALYSIS }, finish_reason: "stop" }] }),
    () => attempt(() => translateText("আমি ভালো আছি।", "bn", "en", { mode: "final" }))
  );
  assert.equal(commentary.value, null, "HTTP 200 with commentary must not produce a translation");
  assert.equal(commentary.error.code, TRANSLATION_OUTPUT_CODES.reasoningLeak);

  const truncated = await withFetch(
    async () =>
      jsonResponse({ choices: [{ message: { content: "I am well and" }, finish_reason: "length" }] }),
    () => attempt(() => translateText("আমি ভালো আছি।", "bn", "en", { mode: "final" }))
  );
  assert.equal(truncated.error.code, TRANSLATION_OUTPUT_CODES.truncated);

  const reasoningOnly = await withFetch(
    async () =>
      jsonResponse({
        choices: [
          {
            message: { content: "", reasoning: "Analyze the Request: the user wants a translation." },
            finish_reason: "stop",
          },
        ],
      }),
    () => attempt(() => translateText("আমি ভালো আছি।", "bn", "en", { mode: "final" }))
  );
  assert.equal(reasoningOnly.error.code, TRANSLATION_OUTPUT_CODES.empty);
});

test("T8: the batch path returns the translation while discarding provider reasoning", async () => {
  const translated = await withFetch(
    async () =>
      jsonResponse({
        choices: [
          { message: { content: BENGALI, reasoning: "reasoning that must not leak" }, finish_reason: "stop" },
        ],
      }),
    () => translateText("I am well.", "en", "bn")
  );
  assert.equal(translated, BENGALI);
  assert.ok(!translated.includes("reasoning"));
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

test("T10: the streaming path fails a truncated stream and never publishes reasoning", async () => {
  const published = [];
  const { error } = await withFetch(
    async () =>
      sseResponse([
        sseData({ choices: [{ delta: { reasoning: ANALYSIS }, finish_reason: null }] }),
        sseData({ choices: [{ delta: { content: "I am well and" }, finish_reason: null }] }),
        sseData({ choices: [{ delta: {}, finish_reason: "length" }] }),
        "data: [DONE]\n\n",
      ]),
    () =>
      attempt(() =>
        translateTextStream("আমি ভালো আছি।", "bn", "en", {
          mode: "live",
          onDelta: (_delta, full) => published.push(full),
        })
      )
  );
  assert.ok(error, "a length-truncated stream must not resolve as a translation");
  assert.equal(error.code, TRANSLATION_OUTPUT_CODES.truncated);
  assert.ok(published.length > 0, "partial output was published progressively");
  assert.ok(!published.join("|").includes("Analyze"), "reasoning was never published");
});

test("T11: a healthy stream resolves and excludes provider reasoning", async () => {
  const text = await withFetch(
    async () =>
      sseResponse([
        sseData({ choices: [{ delta: { reasoning: "Analyze the Request: ..." }, finish_reason: null }] }),
        sseData({ choices: [{ delta: { content: "I am " }, finish_reason: null }] }),
        sseData({ choices: [{ delta: { content: "well." }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
    () => translateTextStream("আমি ভালো আছি।", "bn", "en", { mode: "live" })
  );
  assert.equal(text, "I am well.");

  const { error } = await withFetch(
    async () =>
      sseResponse([
        sseData({ choices: [{ delta: { content: ANALYSIS }, finish_reason: "stop" }] }),
        "data: [DONE]\n\n",
      ]),
    () => attempt(() => translateTextStream("আমি ভালো আছি।", "bn", "en", { mode: "live" }))
  );
  assert.ok(error, "a streamed analysis must fail instead of being finalized");
  assert.equal(error.code, TRANSLATION_OUTPUT_CODES.reasoningLeak);
});

// ---- 9. non-streaming response on the streaming route still falls back ------------
test("T12: a non-SSE 200 response is reported as stream-unsupported (never as streaming)", async () => {
  const { error } = await withFetch(
    async () => ({
      ok: true,
      status: 200,
      headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
      body: null,
    }),
    () => attempt(() => translateTextStream("আমি ভালো আছি।", "bn", "en", { mode: "final" }))
  );
  assert.equal(error.code, "provider_stream_unsupported");
});

