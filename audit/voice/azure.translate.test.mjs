// AZURE TRANSLATOR WIRE CONTRACT (Azure is the primary provider).
//
// Asserts the substitution at the level that actually matters: the request that leaves the
// process and the way the answer is classified. No network is used — the transport is stubbed —
// so the endpoint, the query parameters, the subscription headers and every failure code are
// pinned here, while the free (key-less) fallback keeps its own suite.
//
// Run: node --test audit/voice/azure.translate.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

import {
  AZURE_API_VERSION,
  AZURE_TRANSLATE_ENDPOINT,
  azureConfig,
  azureLanguage,
  azureSource,
  azureTranslate,
  buildAzureRequest,
  parseAzureResponse,
} from "../../src/lib/server/azureTranslate.js";
import { translateText } from "../../src/lib/server/translate.js";

// The transport is always stubbed, so the captured request is the assertion target.
const response = (status, body, { retryAfter = null } = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => (name.toLowerCase() === "retry-after" ? retryAfter : null) },
  text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
});
const azureOk = (text, to = "en") =>
  response(200, [{ detectedLanguage: { language: "bn", score: 1 }, translations: [{ text, to }] }]);

const ENV_1 = { AZURE_TRANSLATOR_KEY_1: "key-one" };
const ENV_2 = { AZURE_TRANSLATOR_KEY_2: "key-two" };

// ---- 1. credentials: KEY_1, with KEY_2 as the documented fallback --------------------
test("A1: credentials resolve from KEY_1, fall back to KEY_2, and never leak into a header", () => {
  const first = azureConfig({ ...ENV_1, AZURE_TRANSLATOR_KEY_2: "key-two-unused" });
  assert.equal(first.key, "key-one");
  assert.equal(first.keySource, "AZURE_TRANSLATOR_KEY_1");

  const second = azureConfig(ENV_2);
  assert.equal(second.key, "key-two", "KEY_2 is used when KEY_1 is absent");
  assert.equal(second.keySource, "AZURE_TRANSLATOR_KEY_2");

  const none = azureConfig({});
  assert.equal(none.key, "", "no key configured");
  assert.equal(none.keySource, null);

  assert.equal(azureConfig({ ...ENV_1, AZURE_TRANSLATOR_REGION: " eastus " }).region, "eastus");
  assert.equal(azureConfig(ENV_1).region, "", "region stays optional");
  assert.equal(azureConfig(ENV_1).endpoint, AZURE_TRANSLATE_ENDPOINT);
  assert.equal(
    azureConfig({ ...ENV_1, AZURE_TRANSLATOR_ENDPOINT: "https://example.test/translator/" }).endpoint,
    "https://example.test/translator/",
    "a sovereign-cloud endpoint can be configured"
  );
});

// ---- 2. the request: endpoint, api-version, languages, headers, body ------------------
test("A2: the request targets the Azure /translate endpoint with the documented headers", () => {
  const request = buildAzureRequest({
    text: "hello world",
    source: "bn",
    target: "en",
    config: azureConfig(ENV_1),
  });
  const url = new URL(request.url);
  assert.ok(
    request.url.startsWith(`${AZURE_TRANSLATE_ENDPOINT}/translate`),
    "the document translation endpoint is used"
  );
  assert.equal(url.searchParams.get("api-version"), AZURE_API_VERSION);
  assert.equal(url.searchParams.get("from"), "bn");
  assert.equal(url.searchParams.get("to"), "en");
  assert.equal(request.headers["Ocp-Apim-Subscription-Key"], "key-one");
  assert.equal(request.headers["Content-Type"], "application/json");
  assert.equal(
    "Ocp-Apim-Subscription-Region" in request.headers,
    false,
    "no region header unless a region is configured"
  );
  assert.deepEqual(JSON.parse(request.body), [{ Text: "hello world" }]);
});

test("A3: a configured region is sent, and auto-detect omits `from`", () => {
  const regional = buildAzureRequest({
    text: "hi",
    source: "auto-detect",
    target: "bn",
    config: azureConfig({ ...ENV_1, AZURE_TRANSLATOR_REGION: "eastus" }),
  });
  assert.equal(regional.headers["Ocp-Apim-Subscription-Region"], "eastus");
  const url = new URL(regional.url);
  assert.equal(url.searchParams.get("from"), null, "auto-detect must not send an explicit source");
  assert.equal(url.searchParams.get("to"), "bn");
});

// ---- 3. language mapping --------------------------------------------------------------
test("A4: language codes are normalized to Azure's shape", () => {
  assert.equal(azureLanguage(" BN "), "bn");
  assert.equal(azureLanguage("PT_BR"), "pt-br", "underscores become dashes");
  assert.equal(azureLanguage("ZH-Hans"), "zh-hans");
  assert.equal(azureSource("auto"), "");
  assert.equal(azureSource("AUTO-DETECT"), "");
  assert.equal(azureSource(""), "");
  assert.equal(azureSource("EN"), "en");
});

// ---- 4. the live call: what is actually sent, and what comes back ---------------------
test("A5: one POST is sent with the key, the languages and the JSON text array", async () => {
  let seen = null;
  const result = await azureTranslate({
    text: "hello world",
    source: "en",
    target: "bn",
    config: azureConfig(ENV_1),
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return azureOk("ওহে বিশ্ব");
    },
  });

  assert.ok(seen.url.startsWith(`${AZURE_TRANSLATE_ENDPOINT}/translate?`), seen.url);
  assert.equal(new URL(seen.url).searchParams.get("api-version"), AZURE_API_VERSION);
  assert.equal(new URL(seen.url).searchParams.get("from"), "en");
  assert.equal(new URL(seen.url).searchParams.get("to"), "bn");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.headers["Ocp-Apim-Subscription-Key"], "key-one");
  assert.equal(seen.init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(seen.init.body), [{ Text: "hello world" }]);
  assert.equal(result.text, "ওহে বিশ্ব");
  assert.equal(result.detectedLanguage, "bn", "the detected source language is surfaced");
});

test("A6: KEY_2 alone is enough to translate (end-to-end through translateText)", async () => {
  const original = globalThis.fetch;
  let sentKey = null;
  globalThis.fetch = async (_url, init) => {
    sentKey = init.headers["Ocp-Apim-Subscription-Key"];
    return azureOk("ওহে");
  };
  process.env.AZURE_TRANSLATOR_KEY_1 = "";
  process.env.AZURE_TRANSLATOR_KEY_2 = "key-two";
  try {
    assert.equal(await translateText("hello", "en", "bn"), "ওহে");
    assert.equal(sentKey, "key-two", "the fallback subscription key is the one used");
  } finally {
    globalThis.fetch = original;
  }
});

// ---- 5. failure classification (unchanged codes, so queue pause logic still works) ----
test("A7: 429 reports provider_rate_limit and honours Retry-After", async () => {
  const limited = await azureTranslate({
    text: "hello world",
    source: "en",
    target: "bn",
    config: azureConfig(ENV_1),
    fetchImpl: async () => response(429, { error: { code: 429001 } }, { retryAfter: "3" }),
  }).catch((error) => error);
  assert.equal(limited.code, "provider_rate_limit");
  assert.equal(limited.retryAfterMs, 3000, "the queue pauses the provider for the reported window");

  const unauthorized = await azureTranslate({
    text: "hello world",
    source: "en",
    target: "bn",
    config: azureConfig(ENV_1),
    fetchImpl: async () => response(401, { error: { code: 401000 } }),
  }).catch((error) => error);
  assert.equal(unauthorized.code, "provider_http", "a bad key is an HTTP-class failure");
  assert.equal(unauthorized.status, 401);

  const serverError = await azureTranslate({
    text: "hello world",
    source: "en",
    target: "bn",
    config: azureConfig(ENV_1),
    fetchImpl: async () => response(503, "upstream unavailable"),
  }).catch((error) => error);
  assert.equal(serverError.code, "provider_http");
});

test("A8: malformed and empty answers are classified, never returned as a translation", async () => {
  const run = (impl) =>
    azureTranslate({
      text: "hello world",
      source: "en",
      target: "bn",
      config: azureConfig(ENV_1),
      fetchImpl: impl,
    }).catch((error) => error);

  assert.equal((await run(async () => response(200, "not json"))).code, "provider_malformed");
  assert.equal((await run(async () => response(200, { error: { code: 400036 } }))).code, "provider_http");
  assert.equal((await run(async () => response(200, []))).code, "provider_malformed");
  assert.equal((await run(async () => response(200, [{ translations: [] }]))).code, "provider_malformed");

  // A blank answer is returned so the SHARED output contract owns the `provider_empty` rule.
  const blank = parseAzureResponse({ status: 200, ok: true, payload: [{ translations: [{ text: "  " }] }] });
  assert.equal(blank.ok, true);
  assert.equal(blank.text, "  ");

  // A missing key is its own code, so the free fallback can rescue it.
  const noKey = await azureTranslate({
    text: "hello",
    source: "en",
    target: "bn",
    config: azureConfig({}),
    fetchImpl: async () => azureOk("x"),
  }).catch((error) => error);
  assert.equal(noKey.code, "translate_no_key");
});

// ---- 6. the pure guard rails ----------------------------------------------------------
test("A9: same-language text never reaches the provider", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return azureOk("x");
  };
  process.env.AZURE_TRANSLATOR_KEY_1 = "key-one";
  process.env.AZURE_TRANSLATOR_KEY_2 = "";
  try {
    assert.equal(await translateText("  already english  ", "en", "EN"), "already english");
    assert.equal(calls, 0, "no request for a same-language translation");
  } finally {
    globalThis.fetch = original;
  }
});

test("A10: an aborted attempt is a timeout and never spends the free fallback", async () => {
  const original = globalThis.fetch;
  const originalStub = globalThis.__freeTranslateStub;
  const freeCalls = [];
  const controller = new AbortController();
  controller.abort(); // already superseded before the request is made
  globalThis.fetch = async () => {
    const error = new Error("aborted");
    error.name = "AbortError";
    throw error;
  };
  globalThis.__freeTranslateStub = async (request) => {
    freeCalls.push(request);
    return { text: "FREE" };
  };
  process.env.AZURE_TRANSLATOR_KEY_1 = "key-one";
  process.env.AZURE_TRANSLATOR_KEY_2 = "";
  try {
    await assert.rejects(
      () => translateText("hello world", "en", "bn", { signal: controller.signal }),
      (error) => error.code === "provider_timeout"
    );
    assert.equal(freeCalls.length, 0, "a cancelled attempt is never retried elsewhere");
  } finally {
    globalThis.fetch = original;
    globalThis.__freeTranslateStub = originalStub;
  }
});
