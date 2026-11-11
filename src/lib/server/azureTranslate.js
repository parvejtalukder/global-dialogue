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
export const azureLanguage = (code) =>
  String(code ?? "").trim().replace(/_/g, "-").toLowerCase();
export const azureSource = (code) => {
  const value = azureLanguage(code);
  return AUTO_SOURCES.has(value) ? "" : value;
};

export const buildAzureUrl = ({ endpoint, source, target }) => {
  const base = String(endpoint || AZURE_TRANSLATE_ENDPOINT).replace(/\/+$/, "");
  const url = new URL(`${base}/translate`);
  url.searchParams.set("api-version", AZURE_API_VERSION);
  const from = azureSource(source);
  if (from) url.searchParams.set("from", from);
  url.searchParams.set("to", azureLanguage(target));
  return url.toString();
};

// The complete wire request (URL + headers + body). `Ocp-Apim-Subscription-Region` is sent ONLY
// when a region is configured: Azure rejects a region header for global (non-regional) keys.
export const buildAzureRequest = ({ text, source, target, config }) => {
  const cfg = config || azureConfig();
  const headers = {
    "Ocp-Apim-Subscription-Key": cfg.key,
    "Content-Type": "application/json",
  };
  if (cfg.region) headers["Ocp-Apim-Subscription-Region"] = cfg.region;
  return {
    url: buildAzureUrl({ endpoint: cfg.endpoint, source, target }),
    headers,
    body: JSON.stringify([{ Text: String(text ?? "") }]),
  };
};

const fails = (code, message, status, extra = {}) => ({ ok: false, code, message, status, ...extra });

// Map one Azure HTTP response onto the app's provider contract. Pure: it receives the already
// parsed payload, so every status/shape can be tested without a network.
export const parseAzureResponse = ({ status, ok, payload, retryAfterSeconds = null }) => {
  const retryAfterMs =
    Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds * 1000 : undefined;

  if (status === 429) {
    return fails("provider_rate_limit", "Translation provider rate limit exceeded.", status, { retryAfterMs });
  }
  if (!ok || (payload && payload.error)) {
    return fails("provider_http", "Translation provider request failed.", status);
  }
  // A successful translation is a one-element array:
  // [{ detectedLanguage, translations: [{ text, to }] }]
  if (!Array.isArray(payload) || payload.length === 0) {
    return fails("provider_malformed", "Translation provider returned an invalid response.", status);
  }
  const entry = payload[0] && typeof payload[0] === "object" ? payload[0] : {};
  const first = Array.isArray(entry.translations) ? entry.translations[0] : null;
  if (!first || typeof first !== "object") {
    return fails("provider_malformed", "Translation provider returned an invalid response.", status);
  }
  return {
    ok: true,
    // An empty string here IS a failure, but that rule is owned by the shared output contract
    // (`provider_empty`), so it is returned as-is instead of being duplicated.
    text: typeof first.text === "string" ? first.text : "",
    detectedLanguage: entry.detectedLanguage?.language || null,
    to: first.to || null,
  };
};

const providerError = (result) => {
  const error = new Error(result.message);
  error.code = result.code;
  if (result.status) error.status = result.status;
  if (result.retryAfterMs) error.retryAfterMs = result.retryAfterMs;
  return error;
};

// Perform ONE translation. Throws `{ code }` errors only (never provider text, never keys).
export const azureTranslate = async ({ text, source, target, signal, config, fetchImpl } = {}) => {
  const cfg = config || azureConfig();
  if (!cfg.key) {
    const error = new Error("AZURE_TRANSLATOR_KEY_1 (or AZURE_TRANSLATOR_KEY_2) is not configured.");
    error.code = "translate_no_key";
    throw error;
  }

  const request = buildAzureRequest({ text, source, target, config: cfg });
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
  // when the response itself claimed success.
  const result = !response.ok
    ? parseAzureResponse({ status: response.status, ok: false, payload: null, retryAfterSeconds: normalized })
    : parseFailed
    ? fails("provider_malformed", "Translation provider returned an invalid response.", response.status)
    : parseAzureResponse({
        status: response.status,
        ok: true,
        payload,
        retryAfterSeconds: normalized,
      });

  if (!result.ok) throw providerError(result);
  return { text: result.text, detectedLanguage: result.detectedLanguage, to: result.to };
};
