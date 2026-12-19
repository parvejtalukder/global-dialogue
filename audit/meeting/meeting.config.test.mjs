// LiveKit CONFIGURATION diagnostics: missing/malformed values must produce NAMED, non-sensitive
// errors (never a key, secret or the full URL), and must not be able to crash the build.
import assert from "node:assert/strict";
import test from "node:test";

import {
  describeConfigFailure,
  livekitDiagnostics,
  readLivekitConfig,
  summarizeConfigProblems,
} from "../../src/lib/server/livekitToken.js";
import { ApiError, handleApiError } from "../../src/lib/server/http.js";

const SECRET = "very-secret-value-0123456789";
const KEY = "APIkey123";
const URL_OK = "wss://kki.livekit.cloud";

test("an entirely absent configuration reports every NAME as missing", () => {
  const cfg = readLivekitConfig({});
  assert.equal(cfg.configured, false);
  assert.deepEqual(cfg.problems, [
    { name: "LIVEKIT_URL", reason: "missing" },
    { name: "LIVEKIT_API_KEY", reason: "missing" },
    { name: "LIVEKIT_API_SECRET", reason: "missing" },
  ]);
});

test("a URL without a supported scheme is INVALID, not merely missing", () => {
  const cfg = readLivekitConfig({
    LIVEKIT_URL: "kki.livekit.cloud",
    LIVEKIT_API_KEY: KEY,
    LIVEKIT_API_SECRET: SECRET,
  });
  assert.equal(cfg.configured, false);
  assert.deepEqual(summarizeConfigProblems(cfg), { missing: [], invalid: ["LIVEKIT_URL"] });
});

test("unexpanded CI references count as INVALID (they look set but can never work)", () => {
  const cfg = readLivekitConfig({
    LIVEKIT_URL: "$(LIVEKIT_URL)",
    LIVEKIT_API_KEY: "${LIVEKIT_API_KEY}",
    LIVEKIT_API_SECRET: SECRET,
  });
  assert.equal(cfg.configured, false);
  assert.deepEqual(summarizeConfigProblems(cfg).invalid, ["LIVEKIT_URL", "LIVEKIT_API_KEY"]);
});

test("quoted values are cleaned and a trailing slash is trimmed", () => {
  const cfg = readLivekitConfig({
    LIVEKIT_URL: `"${URL_OK}/"`,
    LIVEKIT_API_KEY: `'${KEY}'`,
    LIVEKIT_API_SECRET: SECRET,
  });
  assert.equal(cfg.configured, true);
  assert.equal(cfg.url, URL_OK);
  assert.equal(cfg.apiKey, KEY);
  assert.deepEqual(cfg.problems, []);
});

test("diagnostics expose NAMES and a URL scheme only — never a secret", () => {
  const env = { LIVEKIT_URL: URL_OK, LIVEKIT_API_KEY: KEY, LIVEKIT_API_SECRET: SECRET };
  const diagnostics = livekitDiagnostics(env);
  assert.deepEqual(diagnostics, {
    configured: true,
    missing: [],
    invalid: [],
    urlScheme: "wss",
  });

  const serialised = JSON.stringify(diagnostics);
  assert.equal(serialised.includes(SECRET), false, "the API secret must never be serialised");
  assert.equal(serialised.includes(KEY), false, "the API key must never be serialised");
  assert.equal(serialised.includes(URL_OK), false, "the full URL is not needed for diagnostics");
});

test("diagnostics stay useful when a value is malformed", () => {
  const diagnostics = livekitDiagnostics({
    LIVEKIT_URL: "not-a-url",
    LIVEKIT_API_KEY: KEY,
    LIVEKIT_API_SECRET: "",
  });
  assert.equal(diagnostics.configured, false);
  assert.deepEqual(diagnostics.invalid, ["LIVEKIT_URL"]);
  assert.deepEqual(diagnostics.missing, ["LIVEKIT_API_SECRET"]);
  assert.equal(diagnostics.urlScheme, null);
  assert.equal(JSON.stringify(diagnostics).includes(KEY), false);
});

test("the user-facing failure explains WHICH names are wrong and never their values", () => {
  const message = describeConfigFailure({
    configured: false,
    problems: [
      { name: "LIVEKIT_URL", reason: "missing" },
      { name: "LIVEKIT_API_SECRET", reason: "invalid" },
    ],
  });
  assert.match(message, /Video meetings are not configured/);
  assert.match(message, /missing: LIVEKIT_URL/);
  assert.match(message, /invalid: LIVEKIT_API_SECRET/);

  // A configuration object with no detail still produces a safe, generic sentence.
  assert.equal(
    describeConfigFailure({ configured: false }),
    "Video meetings are not configured on this server."
  );
});

test("the 503 carries a stable, machine-readable code (and no secret)", async () => {
  const response = handleApiError(
    new ApiError(503, describeConfigFailure({
      configured: false,
      problems: [{ name: "LIVEKIT_URL", reason: "missing" }],
    }), { code: "livekit_not_configured" })
  );
  assert.equal(response.status, 503);
  const body = await response.json();
  assert.equal(body.success, false);
  assert.equal(body.code, "livekit_not_configured");
  assert.match(body.message, /LIVEKIT_URL/);
  assert.equal(JSON.stringify(body).includes(SECRET), false);
});
