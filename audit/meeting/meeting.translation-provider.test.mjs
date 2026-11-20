// AZURE TRANSLATOR WIRING — does a SPEAKING turn actually get translated?
//
// The existing suites only prove the pure filters. This one drives the REAL group service
// (`startRecording` -> `snapshot` -> `finalizeTurn`) against an in-memory Mongo and asserts:
//   - a LIVE snapshot is translated and stored with mode "live",
//   - the FINAL pass replaces it with mode "final",
//   - a provider rejection fails ONLY that language and keeps its error CODE,
//   - a turn with no stored source language is still translated (and backfilled),
//   - a room with nobody to translate for makes NO provider call and does not throw.
//
// It also pins the Azure wire contract: language-tag casing, the 401 "missing region" hint and
// the provider's own numeric error code (all non-secret diagnostics).
import assert from "node:assert/strict";
import test from "node:test";

import { ObjectId } from "mongodb";

import { createGroupService } from "../../src/lib/server/groups.js";
import {
  AZURE_TRANSLATE_ENDPOINT,
  azureConfig,
  azureDiagnostics,
  azureLanguage,
  azureTranslate,
  buildAzureRequest,
  buildAzureUrl,
  parseAzureResponse,
} from "../../src/lib/server/azureTranslate.js";
import { translateText } from "../../src/lib/server/translate.js";
import { baseLanguage, languageParts, sameLanguage } from "../../src/lib/server/translateCodes.js";
import { translationDiagnostics } from "../../src/lib/server/translateDiagnostics.js";

// ---- a small but faithful in-memory Mongo -------------------------------------------
const getPath = (doc, path) =>
  String(path)
    .split(".")
    .reduce((cur, key) => (cur == null ? undefined : cur[key]), doc);

const setPath = (doc, path, value) => {
  const keys = String(path).split(".");
  let cur = doc;
  for (const key of keys.slice(0, -1)) {
    if (cur[key] == null || typeof cur[key] !== "object") cur[key] = {};
    cur = cur[key];
  }
  cur[keys[keys.length - 1]] = value;
};

const unsetPath = (doc, path) => {
  const keys = String(path).split(".");
  let cur = doc;
  for (const key of keys.slice(0, -1)) {
    if (cur == null || typeof cur !== "object") return;
    cur = cur[key];
  }
  if (cur && typeof cur === "object") delete cur[keys[keys.length - 1]];
};

const isOperatorObject = (cond) =>
  cond != null &&
  typeof cond === "object" &&
  !Array.isArray(cond) &&
  !(cond instanceof ObjectId) &&
  !(cond instanceof Date);

const same = (left, right) => {
  if (left instanceof ObjectId || right instanceof ObjectId) return String(left) === String(right);
  return left === right;
};

const matches = (doc, filter = {}) => {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!cond.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    const value = getPath(doc, key);
    if (cond === null) {
      // Mongo: a missing field matches `null`.
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (isOperatorObject(cond)) {
      if ("$exists" in cond && Boolean(value !== undefined) !== Boolean(cond.$exists)) return false;
      if ("$ne" in cond && same(value, cond.$ne)) return false;
      if ("$in" in cond && !cond.$in.some((candidate) => same(value, candidate))) return false;
      if ("$lt" in cond && !(typeof value === "number" && value < cond.$lt)) return false;
      if ("$lte" in cond && !(typeof value === "number" && value <= cond.$lte)) return false;
      if ("$gt" in cond && !(typeof value === "number" && value > cond.$gt)) return false;
      continue;
    }
    if (!same(value, cond)) return false;
  }
  return true;
};

const applyUpdate = (row, update = {}) => {
  for (const [path, value] of Object.entries(update.$set || {})) setPath(row, path, value);
  for (const [path, value] of Object.entries(update.$setOnInsert || {})) {
    if (getPath(row, path) === undefined) setPath(row, path, value);
  }
  for (const path of Object.keys(update.$unset || {})) unsetPath(row, path);
  return row;
};

const createCollection = (rows) => ({
  async findOne(filter = {}) {
    const row = rows.find((candidate) => matches(candidate, filter));
    return row ? { ...row } : null;
  },
  find(filter = {}) {
    const matched = rows.filter((candidate) => matches(candidate, filter));
    return { async toArray() { return matched.map((row) => ({ ...row })); } };
  },
  async findOneAndUpdate(filter = {}, update = {}, options = {}) {
    let row = rows.find((candidate) => matches(candidate, filter));
    if (!row && options.upsert) {
      row = { ...filter };
      rows.push(row);
    }
    if (!row) return null;
    applyUpdate(row, update);
    return { ...row };
  },
  async insertOne(doc) {
    const row = { _id: doc._id ?? new ObjectId(), ...doc };
    rows.push(row);
    return { insertedId: row._id };
  },
  async updateOne(filter = {}, update = {}) {
    const row = rows.find((candidate) => matches(candidate, filter));
    if (!row) return { matchedCount: 0, modifiedCount: 0 };
    applyUpdate(row, update);
    return { matchedCount: 1, modifiedCount: 1 };
  },
  async deleteOne(filter = {}) {
    const index = rows.findIndex((candidate) => matches(candidate, filter));
    if (index >= 0) rows.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  },
  async deleteMany(filter = {}) {
    for (let index = rows.length - 1; index >= 0; index -= 1) {
      if (matches(rows[index], filter)) rows.splice(index, 1);
    }
    return { deletedCount: 0 };
  },
  async countDocuments(filter = {}) {
    return rows.filter((candidate) => matches(candidate, filter)).length;
  },
});

// ---- LIVE and FINAL triggering -------------------------------------------------------
test('a LIVE snapshot is translated and stored with mode "live"', async () => {
  const world = createWorld();
  const started = await world.start();
  assert.equal(started.speakerLanguage, "bn");

  const live = await world.snapshot(1, "আমার নাম পারভেজ");
  assert.equal(live.outcome, "accepted");
  const translation = live.turn.translations.en;
  assert.ok(translation, "the live turn must carry the reader's translation");
  assert.equal(translation.status, "done");
  assert.equal(translation.mode, "live");
  assert.equal(translation.revision, 1);
  assert.ok(translation.text);
  assert.deepEqual(world.calls, [{ source: "bn", target: "en", mode: "live" }]);
});

test("every new snapshot revision re-translates (per-revision dedup key)", async () => {
  const world = createWorld();
  await world.start();
  await world.snapshot(1, "আমার");
  await world.snapshot(2, "আমার নাম");
  const stored = world.turn();
  assert.equal(stored.translations.en.revision, 2);
  assert.equal(stored.translations.en.mode, "live");
  assert.equal(world.calls.length, 2, "one provider call per revision");
});

test('the FINAL pass replaces the live result with mode "final"', async () => {
  const world = createWorld();
  await world.start();
  await world.snapshot(1, "আমার নাম পারভেজ");
  const finalized = await world.finalize(1, "আমার নাম পারভেজ এবং আমি এখানে আছি");

  const translation = finalized.turn.translations.en;
  assert.equal(finalized.outcome, "final");
  assert.equal(translation.status, "done");
  assert.equal(translation.mode, "final");
  assert.equal(world.calls.at(-1).mode, "final");
});

test("the speaker's own language is never a translation target", async () => {
  const world = createWorld({ speakerLanguage: "bn", readers: ["bn", "en"] });
  await world.start();
  await world.snapshot(1, "আমার নাম পারভেজ");
  assert.deepEqual(
    world.calls.map((call) => call.target),
    ["en"],
    "a Bengali reader must not receive a Bengali->Bengali call"
  );
});

test("a room with NOBODY to translate for makes no provider call and never throws", async () => {
  const world = createWorld({ speakerLanguage: "bn", readers: [] });
  await world.start();
  const live = await world.snapshot(1, "আমার নাম পারভেজ");
  assert.equal(live.outcome, "accepted");
  assert.deepEqual(world.turn().translations || {}, {});
  assert.equal(world.calls.length, 0);
  // Finalize must be just as quiet (it is the path a thrown provider error used to surface on).
  const finalized = await world.finalize(1, "আমার নাম পারভেজ");
  assert.equal(finalized.outcome, "final");
  assert.equal(world.calls.length, 0);
});

test("an EMPTY snapshot does not call the provider", async () => {
  const world = createWorld();
  await world.start();
  const live = await world.snapshot(1, "   ");
  assert.equal(live.outcome, "accepted");
  assert.equal(world.calls.length, 0);
});

test("a turn with NO stored speakerLanguage is still translated, and the source is backfilled", async () => {
  const world = createWorld();
  await world.start();
  // Simulate a legacy turn recorded before the field existed.
  delete world.turn().speakerLanguage;

  const live = await world.snapshot(1, "আমার নাম পারভেজ");
  assert.equal(live.outcome, "accepted");
  assert.deepEqual(world.calls, [{ source: "bn", target: "en", mode: "live" }]);
  assert.equal(world.turn().speakerLanguage, "bn", "the resolved source is persisted for later passes");
  assert.equal(world.turn().translations.en.status, "done");
});

test("a provider failure fails ONLY that language and keeps its ERROR CODE", async () => {
  const world = createWorld({
    readers: ["en", "hi"],
    translate: async (text, source, target) => {
      if (target === "hi") {
        const error = new Error("provider said no");
        error.code = "translate_unauthorized";
        error.status = 401;
        throw error;
      }
      return `[${target}] ${String(text).length}`;
    },
  });
  await world.start();
  const live = await world.snapshot(1, "আমার নাম পারভেজ");
  const { en, hi } = live.turn.translations;
  assert.equal(en.status, "done");
  assert.equal(hi.status, "failed");
  assert.equal(hi.errorCode, "translate_unauthorized");
  // The native transcript is untouched by the failure.
  assert.equal(live.turn.transcript.originalText, "আমার নাম পারভেজ");
});


// ---- a ready-to-drive room ------------------------------------------------------------
const TURN_ID = 1;
const SESSION = "session-1";

const createWorld = ({ speakerLanguage = "bn", readers = ["en"], translate } = {}) => {
  const store = { groups: [], group_members: [], group_turns: [], users: [], group_hands: [] };
  const db = { collection: (name) => createCollection((store[name] ||= [])) };
  const groupId = new ObjectId();
  const speakerId = new ObjectId();
  const speaker = { _id: speakerId, displayName: "Speaker", language: speakerLanguage, role: "reader" };

  store.groups.push({
    _id: groupId,
    name: "Global Dialogue",
    status: "active",
    memberCount: 1 + readers.length,
    floor: {
      turnId: TURN_ID,
      speakerId,
      state: "granted",
      grantedBy: speakerId,
      grantedAt: new Date(),
      grantDeadlineAt: new Date(Date.now() + 60000),
      sessionId: null,
    },
  });
  store.users.push({ _id: speakerId, displayName: "Speaker", language: speakerLanguage });
  store.group_members.push({ groupId, userId: speakerId, status: "active", role: "member" });
  for (const language of readers) {
    const readerId = new ObjectId();
    store.users.push({ _id: readerId, displayName: `Reader ${language}`, language });
    store.group_members.push({ groupId, userId: readerId, status: "active", role: "member" });
  }

  const calls = [];
  const defaultTranslate = async (text, source, target, options = {}) => {
    calls.push({ source, target, mode: options.mode });
    return `[${target}] ${String(text).length}`;
  };
  const service = createGroupService({
    getDB: async () => db,
    translateText: translate || defaultTranslate,
    getIO: () => null,
    // No shared runner: the service falls back to `translateText`, which the test controls.
    runTranslation: null,
    now: () => new Date(),
  });

  return {
    store,
    calls,
    db,
    groupId,
    speaker,
    turn: () => store.group_turns.find((row) => row.turnId === TURN_ID),
    start: () =>
      service.startRecording({ actor: speaker, groupId, turnId: TURN_ID, sessionId: SESSION }),
    snapshot: (revision, originalText) =>
      service.snapshot({ actor: speaker, groupId, turnId: TURN_ID, sessionId: SESSION, revision, originalText }),
    finalize: (revision, originalText) =>
      service.finalizeTurn({ actor: speaker, groupId, turnId: TURN_ID, sessionId: SESSION, revision, originalText }),
  };
};

// ---- Azure wire contract -------------------------------------------------------------
test("language tags are CANONICALIZED, not lower-cased (script/region casing is meaningful)", () => {
  assert.equal(azureLanguage("EN"), "en");
  assert.equal(azureLanguage("bn_BD"), "bn-BD");
  assert.equal(azureLanguage("zh-hans"), "zh-Hans");
  assert.equal(azureLanguage("ZH-HANT"), "zh-Hant");
  assert.equal(azureLanguage("sr-latn-rs"), "sr-Latn-RS");
  assert.equal(azureLanguage(""), "");
  // Auto-detect keeps its sentinel spelling so `azureSource` can strip it.
  assert.equal(azureLanguage("auto-detect"), "auto-detect");
});

test('a source of "auto-detect" omits `from`, and `to` keeps its script casing', () => {
  const url = new URL(buildAzureUrl({ source: "auto-detect", target: "zh-hans" }));
  assert.equal(url.searchParams.has("from"), false, "Azure detects when `from` is absent");
  assert.equal(url.searchParams.get("to"), "zh-Hans");
  assert.equal(url.searchParams.get("api-version"), "3.0");

  const explicit = new URL(buildAzureUrl({ source: "bn", target: "en" }));
  assert.equal(explicit.searchParams.get("from"), "bn");
  assert.equal(explicit.searchParams.get("to"), "en");
});

test("the region header is sent ONLY when a region is configured", () => {
  const global = buildAzureRequest({
    text: "hi",
    source: "en",
    target: "bn",
    config: { key: "k", region: "", endpoint: "" },
  });
  assert.equal(
    "Ocp-Apim-Subscription-Region" in global.headers,
    false,
    "a global key must not send a region"
  );

  const regional = buildAzureRequest({
    text: "hi",
    source: "en",
    target: "bn",
    config: { key: "k", region: "eastus", endpoint: "" },
  });
  assert.equal(regional.headers["Ocp-Apim-Subscription-Region"], "eastus");
  assert.equal(regional.headers["Ocp-Apim-Subscription-Key"], "k");
});

test("KEY_2 is the automatic fallback, and the key SOURCE is reported (never the key)", () => {
  const second = azureConfig({ AZURE_TRANSLATOR_KEY_2: "second" });
  assert.equal(second.key, "second");
  assert.equal(second.keySource, "AZURE_TRANSLATOR_KEY_2");

  const both = azureConfig({ AZURE_TRANSLATOR_KEY_1: "first", AZURE_TRANSLATOR_KEY_2: "second" });
  assert.equal(both.key, "first");
  assert.equal(both.keySource, "AZURE_TRANSLATOR_KEY_1");
  assert.equal(azureConfig({}).keySource, null);
});

test("a REJECTED request keeps its HTTP status, its provider code and a readable code", () => {
  const unauthorized = parseAzureResponse({
    status: 401,
    ok: false,
    payload: { error: { code: 401000, message: "credentials are missing or invalid" } },
  });
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.code, "translate_unauthorized");
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.providerCode, "401000", "Azure's own numeric code is preserved");

  assert.equal(parseAzureResponse({ status: 403, ok: false }).code, "translate_forbidden");
  assert.equal(parseAzureResponse({ status: 400, ok: false }).code, "translate_bad_request");
  assert.equal(parseAzureResponse({ status: 404, ok: false }).code, "translate_endpoint_not_found");
  // An outage stays generic so retries/fallback behave exactly as before.
  assert.equal(parseAzureResponse({ status: 500, ok: false }).code, "provider_http");
  assert.equal(parseAzureResponse({ status: 503, ok: false }).code, "provider_http");
});

test("a rate limit keeps its retry-after, and a good answer is parsed", () => {
  const limited = parseAzureResponse({ status: 429, ok: false, retryAfterSeconds: 7 });
  assert.equal(limited.code, "provider_rate_limit");
  assert.equal(limited.retryAfterMs, 7000);

  const ok = parseAzureResponse({
    status: 200,
    ok: true,
    payload: [{ detectedLanguage: { language: "bn" }, translations: [{ text: "hello", to: "en" }] }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.text, "hello");
  assert.equal(ok.detectedLanguage, "bn");
});

test("a 401 without a region yields the `missing_region` hint (and never the key)", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push({ url, headers: init.headers });
    return {
      ok: false,
      status: 401,
      headers: { get: () => null },
      text: async () => JSON.stringify({ error: { code: 401000, message: "nope" } }),
    };
  };

  await assert.rejects(
    () =>
      azureTranslate({
        text: "hello",
        source: "en",
        target: "bn",
        config: { key: "super-secret", region: "", endpoint: AZURE_TRANSLATE_ENDPOINT },
        fetchImpl,
      }),
    (error) => {
      assert.equal(error.code, "translate_unauthorized");
      assert.equal(error.status, 401);
      assert.equal(error.providerCode, "401000");
      assert.equal(error.hint, "missing_region");
      assert.equal(String(error.message).includes("super-secret"), false, "the key never appears");
      return true;
    }
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].headers["Ocp-Apim-Subscription-Key"], "super-secret");

  // With a region configured the hint is absent: the key itself is then the suspect.
  await assert.rejects(
    () =>
      azureTranslate({
        text: "hello",
        source: "en",
        target: "bn",
        config: { key: "super-secret", region: "eastus", endpoint: AZURE_TRANSLATE_ENDPOINT },
        fetchImpl,
      }),
    (error) => {
      assert.equal(error.hint, undefined);
      return true;
    }
  );
});

test("no key is a clear `translate_no_key`, with no network call", async () => {
  let called = false;
  await assert.rejects(
    () =>
      azureTranslate({
        text: "hello",
        source: "en",
        target: "bn",
        config: { key: "", region: "", endpoint: AZURE_TRANSLATE_ENDPOINT },
        fetchImpl: async () => {
          called = true;
          throw new Error("must not be called");
        },
      }),
    (error) => {
      assert.equal(error.code, "translate_no_key");
      return true;
    }
  );
  assert.equal(called, false);
});

test("`en` and `en-US` are the SAME language; different scripts are NOT", () => {
  assert.equal(sameLanguage("en", "en-US"), true);
  assert.equal(sameLanguage("bn-IN", "bn"), true);
  assert.equal(sameLanguage("zh-Hans", "zh-Hans-CN"), true);
  assert.equal(sameLanguage("zh-Hans", "zh-Hant"), false, "a script must never be cross-served");
  assert.equal(sameLanguage("sr-Latn", "sr-Cyrl"), false);
  assert.equal(sameLanguage("en", "bn"), false);
  assert.equal(sameLanguage("", "en"), false);
  assert.equal(baseLanguage("en-US"), "en");
  assert.deepEqual(languageParts("zh-Hans-CN"), { language: "zh", script: "hans", tag: "zh-hans-cn" });
});

test("translating into a REGIONAL VARIANT of the source needs no provider call", async () => {
  // The regression: `en` -> `en-US` used to reach Azure, echo the text back and be rejected as an
  // unchanged echo - which stored a FAILED translation for that reader.
  assert.equal(await translateText("  Hello there  ", "en", "en-US"), "Hello there");
  assert.equal(await translateText("নমস্কার", "bn", "bn-BD"), "নমস্কার");
});

// ---- diagnostics -----------------------------------------------------------------------
test("/api/health translation diagnostics are non-secret", () => {
  const diagnostics = translationDiagnostics({
    AZURE_TRANSLATOR_KEY_1: "super-secret-key",
    TRANSLATION_QUEUE: "1",
  });
  assert.equal(diagnostics.primary.configured, true);
  assert.equal(diagnostics.primary.keySource, "AZURE_TRANSLATOR_KEY_1");
  assert.equal(diagnostics.primary.regionConfigured, false);
  assert.equal(diagnostics.primary.endpointHost, "api.cognitive.microsofttranslator.com");
  assert.equal(diagnostics.freeFallback, true, "enabled unless explicitly disabled");
  assert.equal(diagnostics.queue.enabled, true);
  assert.equal(diagnostics.queue.redisConfigured, false);
  assert.equal(diagnostics.queue.ranInProcess, true, "queue mode without Redis runs in-process");
  assert.equal(JSON.stringify(diagnostics).includes("super-secret-key"), false, "no key is ever exposed");

  const empty = translationDiagnostics({});
  assert.equal(empty.primary.configured, false);
  assert.equal(empty.primary.keySource, null);
  assert.equal(azureDiagnostics({ AZURE_TRANSLATOR_ENDPOINT: "not a url" }).endpointHost, null);
});


