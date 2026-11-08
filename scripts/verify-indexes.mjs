// Read-only group index preflight. Reports missing / non-unique indexes and
// exits non-zero if the plan is not satisfied. It NEVER creates or drops
// indexes. Create them manually in a maintenance window (see docs/groups.md).
import { getDB, closeDB } from "../src/lib/server/db.js";
import { GROUP_INDEX_PLAN, verifyIndexes } from "../src/lib/server/indexPlan.js";

const main = async () => {
  const db = await getDB();
  const report = await verifyIndexes(db);
  console.log(`Group index plan: ${GROUP_INDEX_PLAN.length} indexes`);
  if (report.ok) {
    console.log("OK - all required indexes are present (including UNIQUE ones).");
  } else {
    if (report.missing.length) console.log(`MISSING:\n - ${report.missing.join("\n - ")}`);
    if (report.wrong.length) console.log(`WRONG:\n - ${report.wrong.join("\n - ")}`);
    console.log("Run this in a MAINTENANCE window before relying on duplicate prevention.");
  }
  await closeDB();
  process.exit(report.ok ? 0 : 1);
};

main().catch((error) => {
  console.error("index preflight error:", error.message);
  process.exit(1);
});
