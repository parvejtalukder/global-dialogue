// HARDENING (part 2): out-of-order / failing live translation updates, client and server.
import assert from "node:assert/strict";
import test from "node:test";

import { mergeTranslations, mergeTurns, readerText } from "../../src/lib/client/groupReducer.js";
import {
  notDowngradeFromFinalFilter,
  translationCommitFilter,
  translationFailureFilter,
} from "../../src/lib/server/translationGuard.js";

const rev = (revision, extra = {}) => ({ text: `text-${revision}`, revision, status: "done", ...extra });

// ---- client merge -------------------------------------------------------------------
test("an OLDER translation never overwrites a newer one", () => {
  const merged = mergeTranslations({ bn: rev(6) }, { bn: rev(5) });
  assert.equal(merged.bn.revision, 6);
  assert.equal(merged.bn.text, "text-6");
});

test("a NEWER translation always wins", () => {
  assert.equal(mergeTranslations({ bn: rev(5) }, { bn: rev(6) }).bn.text, "text-6");
});

test("a transient failure cannot erase readable text at the same revision", () => {
  const failed = { text: "", revision: 6, status: "failed" };
  assert.equal(mergeTranslations({ bn: rev(6) }, { bn: failed }).bn.status, "done");
});

test("a failure still lands when there is nothing readable yet", () => {
  const pending = { text: "", revision: 6, status: "pending" };
  const failed = { text: "", revision: 6, status: "failed" };
  assert.equal(mergeTranslations({ bn: pending }, { bn: failed }).bn.status, "failed");
});

test("a final translation beats a live one at the same revision (and is never downgraded)", () => {
  const live = rev(6, { mode: "live" });
  const final = rev(6, { text: "final-text", mode: "final" });
  assert.equal(mergeTranslations({ bn: live }, { bn: final }).bn.text, "final-text");
  assert.equal(mergeTranslations({ bn: final }, { bn: live }).bn.text, "final-text");
});

test("a new language is accepted and other languages are untouched", () => {
  const merged = mergeTranslations({ bn: rev(4) }, { fr: rev(1) });
  assert.equal(merged.bn.revision, 4);
  assert.equal(merged.fr.revision, 1);
});

test("the merge is idempotent (replayed events change nothing)", () => {
  const once = mergeTranslations({ bn: rev(3) }, { bn: rev(4) });
  assert.deepEqual(mergeTranslations(once, { bn: rev(4) }), once);
});

test("mergeTurns applies the guard, so a reordered live payload is dropped", () => {
  const turn = {
    turnId: 1,
    state: "recording",
    speakerLanguage: "en",
    transcript: { originalText: "hi", transcriptRevision: 6 },
    translations: { bn: rev(6) },
  };
  const reordered = { ...turn, translations: { bn: rev(5) } };
  const merged = mergeTurns([turn], [reordered]);
  assert.equal(merged[0].translations.bn.revision, 6);
  assert.equal(readerText(merged[0], "bn").text, "text-6");
});

// ---- server revision filters (mini Mongo evaluator) ---------------------------------
const getPath = (doc, path) =>
  path.split(".").reduce((cur, key) => (cur == null ? undefined : cur[key]), doc);

const matches = (doc, filter) => {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === "$or") {
      if (!cond.some((sub) => matches(doc, sub))) return false;
      continue;
    }
    const value = getPath(doc, key);
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      if ("$exists" in cond && Boolean(value !== undefined) !== Boolean(cond.$exists)) return false;
      if ("$lt" in cond && !(typeof value === "number" && value < cond.$lt)) return false;
      if ("$lte" in cond && !(typeof value === "number" && value <= cond.$lte)) return false;
      if ("$ne" in cond && value === cond.$ne) return false;
      continue;
    }
    if (value !== cond) return false;
  }
  return true;
};

const PATH = "translations.bn.revision";
const stored = (revision) => ({ translations: { bn: { revision } } });

test("the COMMIT guard allows the first write, the same revision and newer ones", () => {
  assert.equal(matches({}, translationCommitFilter(PATH, 5)), true, "first write");
  assert.equal(matches(stored(5), translationCommitFilter(PATH, 5)), true, "same revision (final pass)");
  assert.equal(matches(stored(4), translationCommitFilter(PATH, 5)), true, "newer incoming");
  assert.equal(matches(stored(6), translationCommitFilter(PATH, 5)), false, "older incoming is refused");
});

test("the FAILURE guard never downgrades the same revision", () => {
  assert.equal(matches(stored(5), translationFailureFilter(PATH, 5)), false);
  assert.equal(matches(stored(4), translationFailureFilter(PATH, 5)), true);
  assert.equal(matches({}, translationFailureFilter(PATH, 5)), true);
});

test("a live result never replaces an already-committed final one", () => {
  const filter = notDowngradeFromFinalFilter("translations.bn.mode");
  assert.equal(matches({ translations: { bn: { mode: "final" } } }, filter), false);
  assert.equal(matches({ translations: { bn: { mode: "live" } } }, filter), true);
  assert.equal(matches({}, filter), true);
});
