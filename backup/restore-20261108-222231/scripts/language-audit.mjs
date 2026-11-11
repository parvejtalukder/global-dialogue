// Voice language capability audit (read-only, credential-free).
//
//   node --env-file=.env scripts/language-audit.mjs
//
// Reads ONLY the distinct `users.language` values and their counts (never names, emails,
// roles or message content) and reports, for each saved language, whether the current
// server-authoritative registry can start live streaming voice for it — plus the exact
// next step for any language that cannot.
import { getDB, closeDB } from "../src/lib/server/db.js";
import { summarizeUserLanguages, formatInventoryReport } from "../src/lib/server/languages/inventory.js";

const main = async () => {
  const db = await getDB();
  const summary = await summarizeUserLanguages(db);
  console.log(formatInventoryReport(summary));
  console.log(
    "\nNote: capability comes from the centralized language registry (verified against the provider's live-streaming documentation). Unknown languages are refused, never auto-detected or switched."
  );
  await closeDB().catch(() => {});
};

main().catch((error) => {
  console.error("[language-audit] failed:", error && error.message);
  process.exit(1);
});
