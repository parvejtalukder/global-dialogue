// Maintenance / drain control.
//
// PURPOSE: stop admitting NEW queue work while the dispatcher and workers keep
// running and DRAIN work that is already queued. Reconciliation only CREATES
// durable intents; it never executes a translation — execution happens only via
// dispatcher -> worker. So draining does not rely on reconcile alone.
//
// State lives in MongoDB (shared, and always reachable from the APP path) and is
// optionally mirrored in Redis; an env fallback works even with no store. No
// message content is involved.
import { queueConfig } from "./config.js";

const MAINT_KEY = "gd:maintenance";
const FLAG_ID = "maintenance";

// The flag is stored in MongoDB (always reachable from the APP path) and,
// optionally, mirrored in Redis (shared, so workers can also observe it).
export async function setMaintenance({ db, redis } = {}, on) {
  if (db) {
    await db.collection("system_flags").findOneAndUpdate(
      { _id: FLAG_ID },
      { $set: { on: Boolean(on), updatedAt: new Date() } },
      { upsert: true, returnDocument: "after" }
    );
  }
  if (redis) {
    if (on) await redis.set(MAINT_KEY, "1");
    else await redis.del(MAINT_KEY);
  }
}

export async function isMaintenance({ db, redis } = {}) {
  if (queueConfig().maintenanceEnv) return true; // env works without any store
  if (db) {
    try {
      const flag = await db.collection("system_flags").findOne({ _id: FLAG_ID });
      if (flag && flag.on) return true;
    } catch {
      /* ignore */
    }
  }
  if (redis) {
    try {
      return (await redis.get(MAINT_KEY)) === "1";
    } catch {
      return false;
    }
  }
  return false;
}

// Verify every layer: message markers, durable intents, and queue jobs.
export async function drainStatus({ db, queue }) {
  const markersPending = await db
    .collection("messages")
    .countDocuments({ "translationQueue.state": "pending" });
  const intentsPending = await db
    .collection("translation_intents")
    .countDocuments({ status: "pending" });
  const intentsDispatched = await db
    .collection("translation_intents")
    .countDocuments({ status: "dispatched" });

  let waiting = 0;
  let active = 0;
  let delayed = 0;
  if (queue && typeof queue.getJobCounts === "function") {
    const counts = await queue.getJobCounts("waiting", "active", "delayed");
    waiting = counts.waiting || 0;
    active = counts.active || 0;
    delayed = counts.delayed || 0;
  }

  const settled =
    intentsPending === 0 &&
    intentsDispatched === 0 &&
    waiting === 0 &&
    active === 0 &&
    delayed === 0;

  return {
    markersPending,
    intentsPending,
    intentsDispatched,
    waiting,
    active,
    delayed,
    settled,
    markersSettled: markersPending === 0,
  };
}

export async function waitForDrain({ db, queue, timeoutMs = 300000, intervalMs = 2000 }) {
  const start = Date.now();
  let last = await drainStatus({ db, queue });
  while (!last.settled && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    last = await drainStatus({ db, queue });
  }
  return last;
}
