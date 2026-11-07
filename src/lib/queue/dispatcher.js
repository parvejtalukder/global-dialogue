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
  const queue = await getQueue();
  // Close the message-save -> intent-create gap before dispatching.
  const intentsReconciled = await reconcileIntents({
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
