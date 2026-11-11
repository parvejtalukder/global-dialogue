// DB-driven language inventory tests (mocked DB): the "list" IS whatever users.language
// holds, so the inventory must classify every saved language and expose actionable next
// steps — while never emitting identity or content.
import test from "node:test";
import assert from "node:assert/strict";

import { collectUserLanguages, summarizeUserLanguages, formatInventoryReport } from "../../src/lib/server/languages/inventory.js";

// Minimal aggregation-only mock: implements just the pipeline stages the module uses.
const mockDb = (docs) => ({
  collection: () => ({
    aggregate: () => ({
      toArray: async () => {
        const counts = new Map();
        for (const doc of docs) {
          const raw = doc && doc.language;
          if (!raw) continue;
          const key = String(raw);
          counts.set(key, (counts.get(key) || 0) + 1);
        }
        return [...counts.entries()]
          .map(([_id, users]) => ({ _id, users }))
          .sort((a, b) => b.users - a.users || String(a._id).localeCompare(String(b._id)));
      },
    }),
  }),
});

const USERS = [
  { language: "bn", name: "should-never-be-read", email: "x@example.com" },
  { language: "bn" },
  { language: "EN" },
  { language: "hi" },
  { language: "ru" },
  { language: "xx-invented" },
  { language: "" },
  {},
];

test("D1: the inventory is built from users.language ALONE (no product list needed)", async () => {
  const rows = await collectUserLanguages(mockDb(USERS));
  assert.deepEqual(
    rows.map((r) => r.code),
    ["bn", "en", "hi", "ru", "xx-invented"].sort((a, b) => (a === "bn" ? -1 : 0)),
    "normalized codes with counts, empty/missing values excluded"
  );
  const summary = await summarizeUserLanguages(mockDb(USERS), {});
  assert.equal(summary.totalUsers, 6, "only users carrying a language are counted (bn x2, en, hi, ru, unknown)");
  assert.deepEqual(summary.supported.map((e) => e.code).sort(), ["bn", "en", "hi"], "verified languages are voice-ready");
  assert.deepEqual(summary.unsupported.map((e) => e.code).sort(), ["ru", "xx-invented"], "the rest are reported, not silently dropped");
});

test("D2: every non-ready language carries an actionable reason and next step", async () => {
  const summary = await summarizeUserLanguages(mockDb(USERS), {});
  for (const entry of summary.unsupported) {
    assert.ok(entry.reason && entry.reason.length > 20, `${entry.code} must explain why`);
    assert.ok(entry.nextStep && entry.nextStep.length > 20, `${entry.code} must say what to do`);
    assert.equal(entry.voiceReady, false);
  }
  const ru = summary.unsupported.find((e) => e.code === "ru");
  assert.match(ru.reason, /not verified|not available/i);
  assert.match(ru.nextStep, /documentation/i);
  const unknown = summary.unsupported.find((e) => e.code === "xx-invented");
  assert.equal(unknown.status, "unknown", "a language absent from the registry is marked unknown");
  assert.match(unknown.nextStep, /missing from the registry/i);
});

test("D3: the report never leaks identity or content, and lists ready languages with counts", async () => {
  const summary = await summarizeUserLanguages(mockDb(USERS), {});
  const report = formatInventoryReport(summary);
  assert.match(report, /saved languages: 5/);
  assert.match(report, /bn\(2\)/, "the most-used language is shown with its user count");
  assert.match(report, /NOT voice-ready/);
  assert.ok(!report.includes("should-never-be-read"), "no names");
  assert.ok(!report.includes("x@example.com"), "no emails");
  assert.ok(!report.includes("{"), "no raw documents");
});

test("D4: a DB-saved language becomes voice-ready as soon as the registry verifies it", async () => {
  const before = await summarizeUserLanguages(mockDb([{ language: "ta" }]), {});
  assert.equal(before.supported.length, 0, "unverified today");
  const env = { DEEPGRAM_LANGUAGE_MAP: JSON.stringify({ ta: { name: "Tamil", models: ["nova-3"], verified: true } }) };
  const after = await summarizeUserLanguages(mockDb([{ language: "ta" }]), env);
  assert.deepEqual(after.supported.map((e) => e.code), ["ta"], "verified via override, no code change");
  assert.equal(after.unsupported.length, 0);
});

test("D5: receiver-side translation readiness is reported independently of recognition", async () => {
  const summary = await summarizeUserLanguages(mockDb([{ language: "ru" }]), {});
  const ru = summary.languages.find((e) => e.code === "ru");
  assert.equal(ru.voiceReady, false, "cannot be recognized by live streaming today");
  assert.equal(ru.translationReady, true, "but it is still a valid translation target (receivers can read it)");
});
