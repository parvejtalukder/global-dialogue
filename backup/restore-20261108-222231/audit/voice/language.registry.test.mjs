// PARAMETERIZED tests for the centralized language capability registry.
// Verifies registry structure, every verified mapping, unsupported handling, model
// compatibility, normalization, sender/receiver combinations and group dedup — WITHOUT
// claiming real provider validation (documented capability only).
import test from "node:test";
import assert from "node:assert/strict";

import {
  LANGUAGE_REGISTRY,
  PROJECT_LANGUAGE_LIST,
  REGISTRY_SOURCE,
  baseLanguageCode,
  buildRegistry,
  distinctTargetLanguages,
  listSupportedStreamingLanguages,
  listUnsupportedLanguages,
  lookupLanguage,
  normalizeLanguageCode,
  resolveRecognition,
  resolveTranslationTarget,
  resolveVoiceSessionLanguages,
} from "../../src/lib/shared/languageRegistry.js";
import { resolveVoiceSession, resolveRecognitionLanguage } from "../../src/lib/server/deepgram.js";

const env = {}; // no DEEPGRAM_LANGUAGE_MAP override -> the shipped registry

test("L1: the registry is the single source of truth and the product list is explicitly missing", () => {
  assert.equal(PROJECT_LANGUAGE_LIST, null, "the canonical 20+ language list is a MISSING product decision");
  assert.match(REGISTRY_SOURCE.doc, /developers\.deepgram\.com/, "verified docs source is recorded");
  assert.match(REGISTRY_SOURCE.statement, /Streaming:Nova/, "the streaming statement is quoted");
  for (const entry of Object.values(LANGUAGE_REGISTRY)) {
    assert.ok(entry.code && entry.name, "every entry has a code and a name");
    assert.ok(entry.translation && entry.translation.id && entry.translation.promptName, "and a translation identifier");
    assert.ok(["supported", "unverified"].includes(entry.status), "with an explicit status");
    if (entry.status === "unverified") {
      assert.ok(entry.streaming.reason && entry.streaming.reason.length > 20, "unsupported entries carry an actionable reason");
      assert.deepEqual(entry.streaming.models, [], "and no streaming model");
    }
  }
});

test("L2: EVERY verified language maps to a documented streaming code + model", () => {
  const verified = Object.values(LANGUAGE_REGISTRY).filter((e) => e.streaming.verified);
  assert.ok(verified.length >= 38, `expected the documented Nova-3 set, got ${verified.length}`);
  for (const entry of verified) {
    const resolved = resolveRecognition(entry.code, env);
    assert.equal(resolved.ok, true, `${entry.code} must resolve for recognition`);
    assert.equal(resolved.language, normalizeLanguageCode(entry.code), "the code is passed as documented");
    assert.equal(resolved.model, "nova-3", "with its documented streaming model");
    assert.equal(resolved.verified, true);
  }
});

test("L3: Bengali is verified for live streaming with the documented code 'bn'", () => {
  const resolved = resolveRecognition("bn", env);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.language, "bn", "the official table lists Bengali as 'bn' (not bn-IN)");
  assert.equal(resolved.name, "Bengali");
  assert.equal(resolved.model, "nova-3");
  const target = resolveTranslationTarget("bn", env);
  assert.equal(target.ok, true);
  assert.equal(target.promptName, "Bengali");
});

test("L4: normalization accepts case/underscore/regional variants without per-language branches", () => {
  assert.equal(normalizeLanguageCode("  EN-gb "), "en-gb");
  assert.equal(normalizeLanguageCode("bn_BD"), "bn-bd");
  assert.equal(baseLanguageCode("en-GB"), "en");
  assert.equal(resolveRecognition("EN-IN", env).language, "en-in", "the documented regional code is kept, normalized consistently");
  assert.equal(resolveRecognition("bn-BD", env).language, "bn", "an unlisted regional code falls back to its verified base");
});

test("L5: unsupported / unknown / missing languages are refused with actionable reasons", () => {
  for (const code of listUnsupportedLanguages(env).map((e) => e.code)) {
    const resolved = resolveRecognition(code, env);
    assert.equal(resolved.ok, false, `${code} must be refused for recognition`);
    assert.equal(resolved.code, "unsupported_language");
    assert.match(resolved.reason, /refused|not verified|not available/i, "with an actionable reason");
  }
  assert.equal(resolveRecognition("xx", env).code, "unknown_language");
  assert.match(resolveRecognition("xx", env).reason, /registry/i);

test("L6: sender/receiver combinations resolve independently and never silently switch", () => {
  const combinations = [
    ["bn", "en", "bn", "en"],
    ["en", "bn", "en", "bn"],
    ["hi", "bn", "hi", "bn"],
    ["ar", "en", "ar", "en"],
    ["ja", "de", "ja", "de"],
    ["zh-HK", "fr", "zh-hk", "fr"],
  ];
  for (const [sender, receiver, expectedSource, expectedTarget] of combinations) {
    const session = resolveVoiceSessionLanguages({ senderLanguage: sender, receiverLanguage: receiver, env });
    assert.equal(session.ok, true, `${sender} → ${receiver} must resolve`);
    assert.equal(session.sourceLanguage, expectedSource, "recognition uses the SENDER language");
    assert.equal(session.targetLanguage, expectedTarget, "translation uses the RECEIVER language");
    const viaDeepgram = resolveVoiceSession({ senderLanguage: sender, receiverLanguage: receiver, config: { env } });
    assert.equal(viaDeepgram.ok, true);
    assert.equal(viaDeepgram.recognition.language, session.recognition.language);
    assert.equal(viaDeepgram.targetLanguage, session.targetLanguage);
  }
  const badSender = resolveVoiceSessionLanguages({ senderLanguage: "ru", receiverLanguage: "en", env });
  assert.equal(badSender.ok, false);
  assert.equal(badSender.scope, "recognition");
  const badReceiver = resolveVoiceSessionLanguages({ senderLanguage: "bn", receiverLanguage: "zz", env });
  assert.equal(badReceiver.ok, false);
  assert.equal(badReceiver.scope, "translation");
});

test("L7: model compatibility is explicit — no verified language claims a model it cannot use", () => {
  const resolved = resolveRecognition("bn", env);
  assert.deepEqual(resolved.models, ["nova-3"], "streaming models come from the registry entry");
  assert.match(LANGUAGE_REGISTRY.bn.streaming.source, /nova-3-language-prompting/, "the source citation is per-entry");
  assert.equal(resolveRecognitionLanguage("ru", { env }), null, "an unverified language yields a refusal, not a guess");
  assert.equal(resolveRecognitionLanguage("bn", { env }).language, "bn");
});

test("L8: operators can extend the registry without code changes (env override)", () => {
  const overridden = {
    DEEPGRAM_LANGUAGE_MAP: JSON.stringify({ ta: { name: "Tamil", models: ["nova-3"], verified: true } }),
  };
  assert.equal(buildRegistry(overridden).ta.status, "supported");
  assert.equal(resolveRecognition("ta", overridden).ok, true);
  const unverified = {
    DEEPGRAM_LANGUAGE_MAP: JSON.stringify({ es: { name: "Spanish", verified: false, reason: "Not confirmed for streaming." } }),
  };
  assert.equal(resolveRecognition("es", unverified).ok, false);
  assert.match(resolveRecognition("es", unverified).reason, /Not confirmed/);
  assert.equal(buildRegistry({ DEEPGRAM_LANGUAGE_MAP: "{not json" }).bn.status, "supported", "a broken override is ignored safely");
});

test("L9: group reuse helper deduplicates by distinct target language", () => {
  const targets = distinctTargetLanguages(["en", "en-US", "bn", "bn-BD", "zz", "", "ru"], env);
  const ids = targets.map((t) => t.id);
  assert.deepEqual([...new Set(ids)], ids, "one entry per distinct target language");
  assert.ok(ids.includes("bn"), "supported targets survive");
  assert.ok(!ids.includes("zz"), "unknown targets are dropped (never invented)");
});

test("L10: the registry exposes the verified list and the unsupported list for operators", () => {
  const supported = listSupportedStreamingLanguages(env);
  assert.ok(supported.includes("bn") && supported.includes("en") && supported.includes("hi"));
  assert.equal(supported.length, Object.values(LANGUAGE_REGISTRY).filter((e) => e.streaming.verified).length);
  const unsupported = listUnsupportedLanguages(env);
  assert.ok(unsupported.length > 0, "unverified languages are explicitly listed");
  assert.ok(unsupported.every((e) => e.reason), "each with a reason");
});

  assert.equal(resolveRecognition("", env).code, "missing_language");
  assert.equal(resolveRecognition(null, env).code, "missing_language");
  assert.equal(resolveTranslationTarget("", env).code, "missing_receiver_language");
  assert.equal(lookupLanguage("xx", env), null);
});
