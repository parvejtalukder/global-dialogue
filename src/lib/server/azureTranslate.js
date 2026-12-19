// MICROSOFT AZURE TRANSLATOR (v3 REST) — the primary translation provider.
//
// Pure, framework-free and side-effect-free on import: nothing reads the environment until a
// translation is actually requested, and nothing is logged from here (callers log CODES only,
// never text or credentials).
//
// Configuration (see .env.example):
//   AZURE_TRANSLATOR_KEY_1      primary subscription key
//   AZURE_TRANSLATOR_KEY_2      optional SECOND key, used automatically when KEY_1 is unset
//   AZURE_TRANSLATOR_REGION     optional region (e.g. "eastus", "westeurope")
//   AZURE_TRANSLATOR_ENDPOINT   optional override of the public endpoint (sovereign clouds/tests)
//
// The two supported operations are `buildAzureRequest` and `parseAzureResponse`, which are
// pure — the network call is a thin wrapper over them, so the whole wire contract is testable
// without a server.
import { providerStatusCode } from "./translateCodes.js";

export const AZURE_TRANSLATE_ENDPOINT = "https://api.cognitive.microsofttranslator.com";
export const AZURE_API_VERSION = "3.0";

// Azure answers fast; this only bounds a hung connection.
export const AZURE_TIMEOUT_MS = 30000;

// Azure accepts at most 50,000 characters per request (and 1,000 elements). Every caller in
// this app is far below that: group transcripts are capped at 4,000 characters and chat
// messages are bounded by the composer, so a single element is always used.
export const AZURE_MAX_CHARS = 50000;

const AUTO_SOURCES = new Set(["", "auto", "auto-detect", "autodetect"]);

// Resolve the credentials ONCE per call, with KEY_2 as the fallback for KEY_1.
export const azureConfig = (env = process.env) => ({
  key: env?.AZURE_TRANSLATOR_KEY_1 || env?.AZURE_TRANSLATOR_KEY_2 || "",
  keySource: env?.AZURE_TRANSLATOR_KEY_1
    ? "AZURE_TRANSLATOR_KEY_1"
    : env?.AZURE_TRANSLATOR_KEY_2
    ? "AZURE_TRANSLATOR_KEY_2"
    : null,
  region: (env?.AZURE_TRANSLATOR_REGION || "").trim(),
  endpoint: (env?.AZURE_TRANSLATOR_ENDPOINT || "").trim() || AZURE_TRANSLATE_ENDPOINT,
});

// `source`/`target` are the app's language codes. Azure speaks BCP-47 with a `-` separator and
// auto-detects when `from` is omitted, which is what "auto-detect" must become.
//
// CASING MATTERS: Azure's catalogue spells script subtags in title case (`zh-Hans`, `zh-Hant`,
// `sr-Latn`) and regions in upper case (`en-US`, `pt-BR`). Lower-casing the WHOLE tag (`zh-hans`)
// is not a valid catalogue entry, so the tag is canonicalized instead: language lower case,
// script `Title`, region `UPPER`.
const isScriptSubtag = (part) => /^[a-z]{4}$/i.test(part);
const isRegionSubtag = (part) => /^([a-z]{2}|[0-9]{3})$/i.test(part);

export const azureLanguage = (code) => {
  const tag = String(code ?? "")
    .trim()
    .replace(/_/g, "-")
    .toLowerCase();
  if (!tag) return "";
  return tag
    .split("-")
    .map((part, index) => {
      if (index === 0) return part;
      if (isScriptSubtag(part)) return part.charAt(0).toUpperCase() + part.slice(1);
      if (isRegionSubtag(part)) return part.toUpperCase();
      return part;
    })
    .join("-");
};
export const azureSource = (code) => {
  const value = azureLanguage(code);
  return AUTO_SOURCES.has(value.toLowerCase()) ? "" : value;
};

// Normalize a SINGLE target or a LIST of targets into unique Azure language tags, preserving
// the caller's order (the response is matched back by tag, and a deterministic order keeps the
// wire request and its tests stable).
export const azureTargets = (value) => {
  const list = Array.isArray(value) ? value : [value];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const tag = azureLanguage(item);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
};

// MULTI-TARGET: Azure Translator v3 accepts the `to` parameter REPEATEDLY in ONE request
// (`&to=en&to=hi&to=bn`) and answers every translation in the same element. That turns a
// 50-person room's per-language fan-out into a single HTTP call.
export const buildAzureUrl = ({ endpoint, source, target, targets } = {}) => {
  const base = String(endpoint || AZURE_TRANSLATE_ENDPOINT).replace(/\/+$/, "");
  const url = new URL(`${base}/translate`);
  url.searchParams.set("api-version", AZURE_API_VERSION);
  const from = azureSource(source);
  if (from) url.searchParams.set("from", from);
  const list = azureTargets(targets !== undefined ? targets : target);
  if (list.length === 0) {
    // Preserve the historical single-target shape (an empty `to=`), so a caller error is still
    // classified by the provider rather than by a local exception.
    url.searchParams.set("to", azureLanguage(target));
  } else {
    for (const tag of list) url.searchParams.append("to", tag);
  }
  return url.toString();
};

// The complete wire request (URL + headers + body). `Ocp-Apim-Subscription-Region` is sent ONLY
// when a region is configured: Azure rejects a region header for global (non-regional) keys.
export const buildAzureRequest = ({ text, source, target, targets, config }) => {
  const cfg = config || azureConfig();
  const headers = {
    "Ocp-Apim-Subscription-Key": cfg.key,
    "Content-Type": "application/json",
  };
  if (cfg.region) headers["Ocp-Apim-Subscription-Region"] = cfg.region;
  return {
    url: buildAzureUrl({ endpoint: cfg.endpoint, source, target, targets }),
    headers,
    body: JSON.stringify([{ Text: String(text ?? "") }]),
  };
};

const fails = (code, message, status, extra = {}) => ({ ok: false, code, message, status, ...extra });

// Azure's own `error.code` (e.g. 401000 "credentials are missing or invalid", 403001 "quota",
// 400036 "unsupported target language"). It is a DIAGNOSTIC identifier, never a secret and
// never message text, so it is carried through to the logs instead of being discarded.
const providerCodeOf = (payload) => {
  const code = payload && typeof payload === "object" ? payload.error?.code : null;
  return code === null || code === undefined ? null : String(code);
};

// Map one Azure HTTP response onto the app's provider contract. Pure: it receives the already
// parsed payload, so every status/shape can be tested without a network.
export const parseAzureResponse = ({ status, ok, payload, retryAfterSeconds = null }) => {
  const retryAfterMs =
    Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : undefined;
  const providerCode = providerCodeOf(payload);

  if (status === 429) {
    return fails("provider_rate_limit", "Translation provider rate limit exceeded.", status, {
      retryAfterMs,
      providerCode,
    });
  }
  if (!ok || (payload && payload.error)) {
    // A REJECTED request is the one case an operator must be able to tell apart from an outage:
    // 401 (bad key / missing region), 403 (quota or disabled resource), 400 (bad language code)
    // and 404 (wrong endpoint) each get their own code. Anything else keeps `provider_http`, so
    // 5xx handling, retries and the free fallback behave exactly as before.
    const code = providerStatusCode(status) || "provider_http";
    return fails(code, "Translation provider request failed.", status, { providerCode });
  }
  // A successful translation is a one-element array whose `translations` list carries ONE entry
  // per requested `to`:
  // [{ detectedLanguage, translations: [{ text, to }, ...] }]
  if (!Array.isArray(payload) || payload.length === 0) {
    return fails("provider_malformed", "Translation provider returned an invalid response.", status);
  }
  const entry = payload[0] && typeof payload[0] === "object" ? payload[0] : {};
  const list = Array.isArray(entry.translations) ? entry.translations : [];
  const translations = list
    .filter((item) => item && typeof item === "object" && typeof item.text === "string")
    .map((item) => ({ to: item.to || null, text: item.text }));
  if (translations.length === 0) {
    return fails("provider_malformed", "Translation provider returned an invalid response.", status);
  }
  // Language-keyed map for the batched callers. Keys are the CANONICAL app spelling (lowercase
  // BCP-47, see `translateCodes`), so `zh-Hans`/`en-US` look up exactly as they were requested.
  const byLanguage = {};
  for (const item of translations) {
    if (!item.to) continue;
    byLanguage[String(item.to).trim().toLowerCase()] = item.text;
  }
  const first = translations[0];
  return {
    ok: true,
    // An empty string here IS a failure, but that rule is owned by the shared output contract
    // (`provider_empty`), so it is returned as-is instead of being duplicated.
    text: first.text,
    detectedLanguage: entry.detectedLanguage?.language || null,
    to: first.to || null,
    // The complete set: one entry per requested target language.
    translations,
    byLanguage,
  };
};

const providerError = (result) => {
  const error = new Error(result.message);
  error.code = result.code;
  if (result.status) error.status = result.status;
  // Safe, non-secret diagnostics: the provider's own numeric error code (if it sent one).
  if (result.providerCode) error.providerCode = result.providerCode;
  if (result.retryAfterMs) error.retryAfterMs = result.retryAfterMs;
  return error;
};

// Perform ONE translation request. `target` (single) and `targets` (list) are both accepted; a
// list is sent as repeated `to=` parameters in ONE request. Throws `{ code }` errors only (never
// provider text, never keys).
export const azureTranslate = async ({ text, source, target, targets, signal, config, fetchImpl } = {}) => {
  const cfg = config || azureConfig();
  if (!cfg.key) {
    const error = new Error("AZURE_TRANSLATOR_KEY_1 (or AZURE_TRANSLATOR_KEY_2) is not configured.");
    error.code = "translate_no_key";
    throw error;
  }

  const request = buildAzureRequest({ text, source, target, targets, config: cfg });
  const doFetch = fetchImpl || globalThis.fetch;
  const response = await doFetch(request.url, {
    method: "POST",
    headers: request.headers,
    body: request.body,
    signal,
  });

  let payload = null;
  let parseFailed = false;
  try {
    payload = JSON.parse(await response.text());
  } catch {
    parseFailed = true;
  }

  const retryAfterSeconds = Number(response.headers?.get?.("retry-after"));
  const normalized = Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : null;
  // A FAILED status is classified by its status (429 / HTTP-class) whatever the body looks like:
  // an operator needs the status, not "malformed". An unparseable body is only `provider_malformed`
  // when the response itself claimed success. The PARSED body is still handed over so Azure's own
  // numeric `error.code` survives into the diagnostic.
  const result = !response.ok
    ? parseAzureResponse({
        status: response.status,
        ok: false,
        payload: parseFailed ? null : payload,
        retryAfterSeconds: normalized,
      })
    : parseFailed
    ? fails("provider_malformed", "Translation provider returned an invalid response.", response.status)
    : parseAzureResponse({
        status: response.status,
        ok: true,
        payload,
        retryAfterSeconds: normalized,
      });

  if (!result.ok) {
    const error = providerError(result);
    // A REGIONAL key sent WITHOUT its `Ocp-Apim-Subscription-Region` header answers 401 — the
    // most common Azure setup mistake, and indistinguishable from a bad key without this hint.
    if (Number(result.status) === 401 && !cfg.region) error.hint = "missing_region";
    throw error;
  }
  return {
    text: result.text,
    detectedLanguage: result.detectedLanguage,
    to: result.to,
    // Every requested language, so a batched caller can commit each one.
    translations: result.translations || [{ to: result.to, text: result.text }],
    byLanguage: result.byLanguage || (result.to ? { [String(result.to).toLowerCase()]: result.text } : {}),
  };
};

// NON-SECRET readiness/diagnostics for ops (`/api/health`). It reports whether a key is present
// and WHICH VARIABLE supplied it - never the key itself, and only the endpoint's HOST, so a
// private/sovereign endpoint is not published either.
export const azureDiagnostics = (env = process.env) => {
  const cfg = azureConfig(env);
  let endpointHost = null;
  try {
    endpointHost = new URL(cfg.endpoint).host;
  } catch {
    endpointHost = null;
  }
  return {
    provider: "azure",
    configured: Boolean(cfg.key),
    keySource: cfg.keySource,
    regionConfigured: Boolean(cfg.region),
    endpointHost,
  };
};
