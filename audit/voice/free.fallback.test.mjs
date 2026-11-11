// FREE (key-less) TRANSLATION FALLBACK.
//
// Proves the fallback contract end-to-end through the REAL translateText:
//   - it rescues provider outages (rate limit, HTTP/transport error, timeout, malformed,
//     empty/truncated output, and NO API KEY at all),
//   - it NEVER masks the primary failure (if it also fails, the original code is rethrown),
//   - it never runs for caller-contract errors, for same-language calls, or when disabled,
//   - and the installed package really exposes a usable `translate`.
//
// Run: node --test audit/voice/free.fallback.test.mjs   (no alias loader, no network)
import test from "node:test";
import assert from "node:assert/strict";

import {
  NON_FALLBACK_CODES,
  freeSourceFor,
  freeTargetFor,
  isFreeFallbackEnabled,
  loadFreeTranslator,
  normalizeFreeOutput,
  shouldUseFreeFallback,
} from "../../src/lib/server/freeTranslate.js";
import { translateText } from "../../src/lib/server/translate.js";

// --- environment helpers (restore exactly, even when a name was originally unset) -------
const realFetch = globalThis.fetch;
const envOriginals = new Map();
const setEnv = (name, value) => {
  if (!envOriginals.has(name)) envOriginals.set(name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : null);
  if (value === null) delete process.env[name];
  else process.env[name] = value;
};
const restoreEnv = () => {
  for (const [name, value] of envOriginals) {
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
  envOriginals.clear();
};
const restoreFetch = () => {
  globalThis.fetch = realFetch;
};

const providerResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
  headers: { get: () => null },
});
// Azure-shaped success answer: [{ translations: [{ text, to }] }].
const providerText = (content) => providerResponse(200, [{ translations: [{ text: content, to: "bn" }] }]);

// Runs `body` with the provider and the free translator stubbed, collecting free calls.
const withStubs = async ({ provider, free, gate = "1", apiKey = "test-key" }, body) => {
  const originalStub = globalThis.__freeTranslateStub;
  const freeCalls = [];
  globalThis.fetch = provider;
  globalThis.__freeTranslateStub = async (request) => {
    freeCalls.push(request);
    return typeof free === "function" ? free(request) : { text: `FREE[${request.to}]:${request.text}` };
  };
  setEnv("AZURE_TRANSLATOR_KEY_1", apiKey);
  // KEY_2 is the documented fallback for KEY_1, so a hermetic test must clear BOTH (otherwise a
  // developer's real second key would silently satisfy the "no key" case).
  setEnv("AZURE_TRANSLATOR_KEY_2", null);
  setEnv("TRANSLATE_FREE_FALLBACK", gate);
  try {
    return await body(freeCalls);
  } finally {
    globalThis.__freeTranslateStub = originalStub;
    restoreFetch();
    restoreEnv();
  }
};

test("F1: the pure decision helpers never delegate a caller-contract error", () => {
  assert.equal(isFreeFallbackEnabled({}), true, "enabled by default");
  for (const off of ["0", "false", "off", "no", " OFF "]) {
    assert.equal(isFreeFallbackEnabled({ TRANSLATE_FREE_FALLBACK: off }), false, `"${off}" disables it`);
  }
  for (const on of ["1", "true", "yes", ""]) {
    assert.equal(isFreeFallbackEnabled({ TRANSLATE_FREE_FALLBACK: on }), true, `"${on}" keeps it on`);
  }

  assert.equal(shouldUseFreeFallback({ error: null, text: "hi" }), false, "no error -> nothing to rescue");
  assert.equal(shouldUseFreeFallback({ error: { code: "provider_http" }, text: "   " }), false, "no text -> nothing to translate");
  for (const code of NON_FALLBACK_CODES) {
    assert.equal(shouldUseFreeFallback({ error: { code }, text: "hi" }), false, `${code} is a caller bug`);
  }
  for (const code of ["translate_no_key", "provider_http", "provider_rate_limit", "provider_timeout", "provider_malformed", "provider_empty", "provider_truncated", "provider_reasoning_leak", "provider_invalid_output", "something_unknown"]) {
    assert.equal(shouldUseFreeFallback({ error: { code }, text: "hi" }), true, `${code} falls back`);
  }

  assert.equal(freeSourceFor("auto-detect"), "auto");
  assert.equal(freeSourceFor(""), "auto");
  assert.equal(freeSourceFor(" EN "), "en");
  assert.equal(freeTargetFor(" BN "), "bn");

  assert.equal(normalizeFreeOutput({ text: "  halo  " }), "halo");
  assert.equal(normalizeFreeOutput("  plain  "), "plain");
  assert.throws(() => normalizeFreeOutput({ text: "" }), (error) => error.code === "provider_empty");
  assert.throws(() => normalizeFreeOutput({}), (error) => error.code === "provider_empty");
});

test("F2: the installed package exposes a usable translate()", async () => {
  const translate = await loadFreeTranslator();
  assert.equal(typeof translate, "function", "@vitalets/google-translate-api is installed and integrated");
});

test("F3: a rate-limited provider is rescued by the free translator", async () => {
  await withStubs({ provider: async () => providerResponse(429, { error: { message: "slow down" } }) }, async (freeCalls) => {
    const translated = await translateText("hello world", "en", "bn");
    assert.equal(translated, "FREE[bn]:hello world", "the free translation is returned cleanly as a string");
    assert.deepEqual(freeCalls, [{ text: "hello world", from: "en", to: "bn" }], "the free call gets the text + languages");
  });
});

test("F4: empty / truncated / malformed provider output is rescued (no silent empty text)", async () => {
  await withStubs({ provider: async () => providerText("") }, async () => {
    assert.equal(await translateText("hello", "en", "bn"), "FREE[bn]:hello", "provider_empty falls back");
  });
  await withStubs({ provider: async () => providerText("partial [truncated]") }, async () => {
    assert.equal(await translateText("hello", "en", "bn"), "FREE[bn]:hello", "provider_truncated falls back");
  });
  await withStubs(
    { provider: async () => ({ ok: true, status: 200, text: async () => "not json", headers: { get: () => null } }) },
    async () => {
      assert.equal(await translateText("hello", "en", "bn"), "FREE[bn]:hello", "provider_malformed falls back");
    }
  );
});

test("F5: transport failures and timeouts are rescued", async () => {
  await withStubs(
    {
      provider: async () => {
        throw new Error("socket hang up");
      },
    },
    async () => {
      assert.equal(await translateText("hello", "en", "bn"), "FREE[bn]:hello");
    }
  );
  await withStubs(
    {
      provider: async () => {
        const error = new Error("aborted");
        error.name = "AbortError";
        throw error;
      },
    },
    async () => {
      assert.equal(await translateText("hello", "en", "bn"), "FREE[bn]:hello", "provider_timeout falls back");
    }
  );
});

test("F6: a MISSING API KEY no longer means 'no translation at all'", async () => {
  await withStubs(
    {
      apiKey: null,
      provider: async () => {
        throw new Error("the provider must not be called without a key");
      },
    },
    async (freeCalls) => {
      assert.equal(await translateText("hello", "en", "bn"), "FREE[bn]:hello");
      assert.equal(freeCalls.length, 1, "translate_no_key is exactly what the free provider exists for");
    }
  );
});

test("F7: the fallback NEVER masks the primary failure", async () => {
  await withStubs(
    {
      provider: async () => providerResponse(429, { error: {} }),
      free: async () => {
        throw new Error("the free endpoint is down too");
      },
    },
    async () => {
      await assert.rejects(
        () => translateText("hello", "en", "bn"),
        (error) => error.code === "provider_rate_limit",
        "the ORIGINAL code survives (queue retry and diagnostics depend on it)"
      );
    }
  );
  await withStubs({ provider: async () => providerText(""), free: async () => ({ text: "   " }) }, async () => {
    await assert.rejects(
      () => translateText("hello", "en", "bn"),
      (error) => error.code === "provider_empty",
      "an empty fallback answer is not a translation either"
    );
  });
});

test("F8: the fallback is skipped for caller errors, same-language text, and when disabled", async () => {
  await withStubs(
    {
      provider: async () => {
        throw new Error("no provider call expected");
      },
    },
    async (freeCalls) => {
      await assert.rejects(() => translateText("   ", "en", "bn"), (error) => error.code === "translate_empty_input");
      await assert.rejects(() => translateText("hello", "en", "  "), (error) => error.code === "translate_missing_target");
      assert.equal(freeCalls.length, 0, "caller-contract errors are never delegated to another provider");
    }
  );

  await withStubs(
    {
      provider: async () => {
        throw new Error("same-language text is returned without any provider call");
      },
    },
    async (freeCalls) => {
      assert.equal(await translateText("same", "en", "EN"), "same");
      assert.equal(freeCalls.length, 0, "no fallback when the source already equals the target");
    }
  );

  await withStubs({ provider: async () => providerResponse(500, {}), gate: "0" }, async (freeCalls) => {
    await assert.rejects(
      () => translateText("hello", "en", "bn"),
      (error) => error.code === "provider_http",
      "TRANSLATE_FREE_FALLBACK=0 keeps the previous provider-only behaviour"
    );
    assert.equal(freeCalls.length, 0, "...and the free provider is never called");
  });
});

test("F9: the free call receives the trimmed text and resolved languages (live mode included)", async () => {
  await withStubs({ provider: async () => providerResponse(503, {}) }, async (freeCalls) => {
    const translated = await translateText("  a segment  ", "auto-detect", "TA", { mode: "live" });
    assert.equal(translated, "FREE[ta]:a segment");
    assert.deepEqual(
      freeCalls[0],
      { text: "a segment", from: "auto", to: "ta" },
      "an unknown source maps to Google's 'auto' and the target is lowercased"
    );
  });
});
