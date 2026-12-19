// BATCHED AZURE TRANSLATOR v3 — ONE provider request for every target language in the room.
import assert from "node:assert/strict";
import test from "node:test";

import {
  AZURE_TRANSLATE_ENDPOINT,
  azureTargets,
  azureTranslate,
  buildAzureRequest,
  parseAzureResponse,
} from "../../src/lib/server/azureTranslate.js";
import { translateMany } from "../../src/lib/server/translate.js";

test("ONE request carries every target language as repeated `to=` parameters", () => {
  const request = buildAzureRequest({
    text: "hello",
    source: "en",
    targets: ["bn", "hi", "BN"],
    config: { key: "k", region: "", endpoint: "https://api.test" },
  });
  const url = new URL(request.url);
  assert.deepEqual(url.searchParams.getAll("to"), ["bn", "hi"], "deduped, one `to=` per language");
  assert.equal(url.searchParams.get("from"), "en");
  assert.equal(url.searchParams.get("api-version"), "3.0");
  assert.equal(
    "Ocp-Apim-Subscription-Region" in request.headers,
    false,
    "a global key must never send a region header"
  );
  assert.deepEqual(JSON.parse(request.body), [{ Text: "hello" }]);
  assert.deepEqual(azureTargets(["zh-hans", "zh-Hans"]), ["zh-Hans"]);
});

test("a multi-target response is parsed into EVERY translation, language-keyed", () => {
  const parsed = parseAzureResponse({
    status: 200,
    ok: true,
    payload: [
      {
        detectedLanguage: { language: "en" },
        translations: [
          { text: "নমস্কার", to: "bn" },
          { text: "नमस्ते", to: "hi" },
        ],
      },
    ],
  });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.byLanguage, { bn: "নমস্কার", hi: "नमस्ते" });
  assert.equal(parsed.translations.length, 2);
  assert.equal(parsed.text, "নমস্কার", "the single-target contract still answers the first text");
});

test("azureTranslate sends ONE HTTP request for all targets", async () => {
  const seen = [];
  const result = await azureTranslate({
    text: "hello",
    source: "en",
    targets: ["bn", "hi"],
    config: { key: "secret", region: "", endpoint: AZURE_TRANSLATE_ENDPOINT },
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), headers: init.headers });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify([
            { translations: [{ text: "নমস্কার", to: "bn" }, { text: "नमस्ते", to: "hi" }] },
          ]),
      };
    },
  });
  assert.equal(seen.length, 1, "one request, not one per language");
  assert.deepEqual(new URL(seen[0].url).searchParams.getAll("to"), ["bn", "hi"]);
  assert.equal(result.byLanguage.hi, "नमस्ते");
});

test("translateMany short-circuits the source language and isolates an omitted target", async () => {
  const originalFetch = globalThis.fetch;
  const previousKey = process.env.AZURE_TRANSLATOR_KEY_1;
  const requests = [];
  process.env.AZURE_TRANSLATOR_KEY_1 = "test-key";
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      // The provider answers Bengali only: Hindi must fail ALONE.
      text: async () =>
        JSON.stringify([
          { detectedLanguage: { language: "en" }, translations: [{ text: "নমস্কার", to: "bn" }] },
        ]),
    };
  };
  try {
    const out = await translateMany("hello everyone", "en", ["bn", "hi", "en"]);
    assert.equal(requests.length, 1, "ONE provider call for the whole room");
    assert.deepEqual(new URL(requests[0]).searchParams.getAll("to"), ["bn", "hi"]);
    assert.equal(out.translations.bn, "নমস্কার");
    assert.equal(out.translations.en, "hello everyone", "same language needs no provider");
    assert.ok(out.failures.hi, "a missing language is a per-language failure");
    assert.equal(out.failures.bn, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousKey === undefined) delete process.env.AZURE_TRANSLATOR_KEY_1;
    else process.env.AZURE_TRANSLATOR_KEY_1 = previousKey;
  }
});
