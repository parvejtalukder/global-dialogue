// Translation-service error classification (MOCKED fetch; no real provider).
//
// The FREE fallback (Google) is disabled here ON PURPOSE: this suite asserts that a
// provider failure is classified and SURFACED, which is only observable when no second
// provider is allowed to rescue the call. The fallback itself is covered by
// audit/voice/free.fallback.test.mjs.
import { translateText } from "../../src/lib/server/translate.js";

process.env.TRANSLATE_FREE_FALLBACK = "0";

let pass = 0;
let fail = 0;
const out = [];
const ok = (n, c) => {
  out.push(`${c ? "PASS" : "FAIL"} - ${n}`);
  c ? pass++ : fail++;
};
const realFetch = globalThis.fetch;
const setFetch = (fn) => {
  globalThis.fetch = fn;
};
const jsonResp = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
  headers: { get: () => null },
});
process.env.AZURE_TRANSLATOR_KEY_1 = "test-key";

const run = async () => {
  const args = ["hello world", "en", "bn"];
  const expectCode = async (label, code) => {
    try {
      await translateText(...args);
      ok(label, false);
    } catch (e) {
      ok(label, e.code === code);
    }
  };

  setFetch(async () => jsonResp(429, { error: { code: 429001, message: "rate limit" } }));
  await expectCode("rate limit -> provider_rate_limit", "provider_rate_limit");

  setFetch(async () => {
    const err = new Error("aborted");
    err.name = "AbortError";
    throw err;
  });
  await expectCode("timeout -> provider_timeout", "provider_timeout");

  setFetch(async () => jsonResp(200, [{ translations: [{ text: "", to: "bn" }] }]));
  await expectCode("empty output -> provider_empty", "provider_empty");

  setFetch(async () =>
    jsonResp(200, [{ translations: [{ text: "I am well and [truncated]", to: "bn" }] }])
  );
  await expectCode("truncation marker -> provider_truncated", "provider_truncated");

  setFetch(async () => jsonResp(401, { error: { code: 401000, message: "invalid key" } }));
  await expectCode("bad credentials -> provider_http", "provider_http");

  setFetch(async () => ({ ok: true, status: 200, text: async () => "not json", headers: { get: () => null } }));
  await expectCode("malformed output -> provider_malformed", "provider_malformed");

  setFetch(async () => {
    throw new Error("should not fetch for same-language");
  });
  const same = await translateText("hi", "en", "en");
  ok("same-language passthrough (no provider call)", same === "hi");

  globalThis.fetch = realFetch;
  console.log(out.join("\n"));
  console.log(`SUMMARY live.translate (mocked): N=${pass + fail} pass=${pass} fail=${fail}`);
  process.exit(fail === 0 ? 0 : 1);
};

run();
