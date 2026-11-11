// DB-DRIVEN LANGUAGE INVENTORY.
//
// There is deliberately NO hand-maintained product language list: the languages that
// matter are exactly the values saved in `users.language`. This module turns those DB
// values into an authoritative capability report by cross-referencing the centralized
// registry, so:
//   - a language a real user speaks is never invisible, and
//   - an unverified language is reported with the exact work needed, instead of being
//     guessed, auto-detected or silently switched to English.
//
// Content-free by construction: only language codes and counts are read/returned.
import {
  buildRegistry,
  normalizeLanguageCode,
  resolveRecognition,
  resolveTranslationTarget,
} from "../../shared/languageRegistry.js";

// Distinct saved languages + how many users use each. Aggregation only: no names, no
// emails, no message content ever leaves this function.
export const collectUserLanguages = async (db) => {
  const pipeline = [
    { $match: { language: { $exists: true, $nin: [null, ""] } } },
    { $group: { _id: "$language", users: { $sum: 1 } } },
    { $sort: { users: -1, _id: 1 } },
  ];
  const rows = await db.collection("users").aggregate(pipeline).toArray();
  return rows
    .map((row) => ({ code: normalizeLanguageCode(row._id), users: Number(row.users) || 0 }))
    .filter((row) => row.code);
};

// Which saved languages can actually be used for voice today, and which cannot (with the
// precise, actionable next step for each of them).
export const summarizeUserLanguages = async (db, env = process.env) => {
  const registry = buildRegistry(env);
  const languages = await collectUserLanguages(db);
  const entries = languages.map((row) => {
    const recognition = resolveRecognition(row.code, env);
    const target = resolveTranslationTarget(row.code, env);
    const registryEntry = registry[row.code] || registry[row.code.split("-")[0]] || null;
    return {
      code: row.code,
      users: row.users,
      name: (registryEntry && registryEntry.name) || recognition.name || row.code,
      voiceReady: Boolean(recognition.ok),
      translationReady: Boolean(target.ok),
      status: recognition.ok ? "supported" : registryEntry ? registryEntry.status : "unknown",
      // The actionable reason a user of this language cannot use voice yet (or "" if they can).
      reason: recognition.ok ? "" : recognition.reason,
      nextStep: recognition.ok
        ? ""
        : registryEntry
        ? "Confirm this language's live-streaming code and model in the provider documentation, then add/verify it in the language registry (or DEEPGRAM_LANGUAGE_MAP)."
        : "This language is missing from the registry entirely: confirm it in the provider documentation and add it.",
    };
  });
  return {
    totalUsers: entries.reduce((sum, entry) => sum + entry.users, 0),
    languages: entries,
    supported: entries.filter((entry) => entry.voiceReady),
    unsupported: entries.filter((entry) => !entry.voiceReady),
    generatedFor: "voice capability audit (server-authoritative registry + users.language)",
  };
};

// One-line, credential-free summary for logs/CLI output.
export const formatInventoryReport = (summary) => {
  const lines = [
    `saved languages: ${summary.languages.length} (users: ${summary.totalUsers})`,
    `voice-ready: ${summary.supported.map((e) => `${e.code}(${e.users})`).join(", ") || "none"}`,
  ];
  if (summary.unsupported.length) {
    lines.push("NOT voice-ready (actionable):");
    for (const entry of summary.unsupported) {
      lines.push(`  - ${entry.code} (${entry.users} users): ${entry.reason}`);
    }
  }
  return lines.join("\n");
};
