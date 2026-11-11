// Real dispatcher wiring: drains durable intents into BullMQ on an interval.
import { queueConfig } from "./config.js";
import { dispatchOnce } from "./dispatcher-core.js";

export async function runDispatcherOnce({ getDB }) {
  const cfg = queueConfig();
  if (!cfg.enabled) {
    throw new Error("TRANSLATION_QUEUE is not enabled (set TRANSLATION_QUEUE=1).");
  }
  const db = await getDB();
  const { getQueue } = await import("./queues.js");
  const { reconcileIntents } = await import("./reconcile.js");
  const { isMaintenance } = await import("./maintenance.js");
  const { getRedis } = await import("./redis.js");
  const queue = await getQueue();
  const maintenance = await isMaintenance({ db, redis: await getRedis() });
  // During maintenance we do NOT create NEW intents (admission stopped); we STILL
  // dispatch existing pending intents so workers can drain them.
  const intentsReconciled = maintenance
    ? { scanned: 0, created: 0, skipped: "maintenance" }
    : await reconcileIntents({
        db,
        graceMs: cfg.reconcileGraceMs,
        limit: cfg.reconcileBatch,
      });
  const dispatched = await dispatchOnce({
    db,
    queue,
    limit: cfg.dispatchBatch,
    stallMs: cfg.dispatchStallMs,
    retentionCompleted: cfg.retentionCompleted,
    retentionFailed: cfg.retentionFailed,
    agingStepMs: cfg.agingStepMs,
  });
  return { ...dispatched, intentsReconciled };
}

// Bounded background loop with graceful stop.
export function startDispatcher({ getDB, intervalMs = 2000 }) {
  let stopping = false;
  const loop = async () => {
    while (!stopping) {
      try {
        await runDispatcherOnce({ getDB });
      } catch {
        // Transient (Redis/Mongo) failure: retry on the next pass.
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
  };
  void loop();
  return {
    stop() {
      stopping = true;
    },
  };
}
