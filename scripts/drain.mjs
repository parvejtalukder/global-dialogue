// Drain / maintenance CLI.
//   node --env-file=.env scripts/drain.mjs status   # show markers/intents/jobs
//   node --env-file=.env scripts/drain.mjs on       # stop admitting NEW queue work
//   node --env-file=.env scripts/drain.mjs off      # resume admitting work
//   node --env-file=.env scripts/drain.mjs wait      # block until queue is settled
import { getDB, closeDB } from "../src/lib/server/db.js";
import { getRedis } from "../src/lib/queue/redis.js";
import { getQueue } from "../src/lib/queue/queues.js";
import {
  setMaintenance,
  drainStatus,
  waitForDrain,
} from "../src/lib/queue/maintenance.js";

const cmd = process.argv[2] || "status";

const main = async () => {
  const redis = await getRedis();
  const db = await getDB();

  if (cmd === "on") {
    await setMaintenance({ db, redis }, true);
    console.log("maintenance ON - new queue work is refused (existing work drains)");
  } else if (cmd === "off") {
    await setMaintenance({ db, redis }, false);
    console.log("maintenance OFF - new queue work is admitted again");
  } else if (cmd === "wait") {
    const queue = await getQueue();
    const status = await waitForDrain({ db, queue });
    console.log("drain:", JSON.stringify(status));
    if (!status.settled) process.exitCode = 1;
    await queue.close();
  } else {
    const queue = await getQueue();
    const status = await drainStatus({ db, queue });
    console.log("status:", JSON.stringify(status));
    await queue.close();
  }

  await closeDB();
  await redis.quit();
};

main().catch((error) => {
  console.error("drain error:", error.message);
  process.exit(1);
});
