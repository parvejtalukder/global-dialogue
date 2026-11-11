// Dispatcher core: drains durable pending intents into BullMQ idempotently.
// `queue` is injected (BullMQ Queue in production, a mock in tests). Progress is
// marked only AFTER a successful enqueue. High-priority (final/retry) work is
// bounded per pass so ordinary text can never be starved.
import { TRANSLATION_QUEUE_NAME } from "./config.js";
import {
  buildJobId,
  pendingBatch,
  markDispatched,
  markPending,
  markDone,
  markFailed,
  intentsCollection,
} from "./intents.js";
import { effectivePriority, weightedOrder, isHighKind, ageOf } from "./scheduler.js";

export const isHighPriority = isHighKind;

const jobState = async (job) => {
  if (!job || typeof job.getState !== "function") return null;
  try {
    return await job.getState();
  } catch {
    return null;
  }
};

export async function dispatchOnce({
  db,
  queue,
  limit = 50,
  stallMs = 30000,
  retentionCompleted = 200,
  retentionFailed = 500,
  agingStepMs = 30000,
  now = () => new Date(),
}) {
  // Reconcile stuck DISPATCHED intents against real job state before dispatching.
  const reconciled = await reconcileDispatched({ db, queue, stallMs, now });

  // FIFO batch, then WEIGHTED round-robin across classes so no single class can
  // dominate the order.
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const batch = weightedOrder(await pendingBatch(db, limit, nowDate));
  // Bounded fairness: never enqueue more than half the batch as high-priority,
  // so a flood of finalizations cannot starve ordinary text jobs.
  const highCap = Math.max(1, Math.ceil(limit / 2));
  let high = 0;
  let dispatched = 0;

  for (const intent of batch) {
    if (isHighPriority(intent.kind)) {
      if (high >= highCap) continue;
      high++;
    }
    try {
      const job = await queue.add(
        TRANSLATION_QUEUE_NAME,
        { intentId: String(intent._id) },
        {
          jobId: buildJobId(intent._id), // deterministic -> BullMQ dedupes
          // Aging: an older waiting job gains precedence over fresh work.
          priority: effectivePriority(intent.kind, ageOf(intent, nowMs), {
            agingStepMs,
          }),
          removeOnComplete: { count: retentionCompleted },
          removeOnFail: { count: retentionFailed },
        }
      );
      // An existing job with the same ID may already be completed or failed.
      const state = await jobState(job);
      if (state === "completed") {
        await markDone(db, intent._id, now());
        continue;
      }
      if (state === "failed") {
        await markFailed(db, intent._id, "queue_failed", now());
        continue;
      }
      await markDispatched(db, intent._id, now());
      dispatched++;
    } catch {
      // Enqueue failed: leave PENDING so a later pass retries (durable outbox).
    }
  }

  return { dispatched, scanned: batch.length, reconciled };
}

// Recovery: NEVER leave an intent permanently DISPATCHED.
export async function reconcileDispatched({
  db,
  queue,
  stallMs,
  now = () => new Date(),
}) {
  const cutoff = new Date(now().getTime() - stallMs);
  const stuck = await intentsCollection(db)
    .find({ status: "dispatched", dispatchedAt: { $lt: cutoff } })
    .limit(200)
    .toArray();

  let repended = 0;
  let settled = 0;
  for (const intent of stuck) {
    let job = null;
    try {
      job =
        queue && typeof queue.getJob === "function"
          ? await queue.getJob(buildJobId(intent._id))
          : null;
    } catch {
      job = null;
    }
    if (!job) {
      // Redis lost the job (or it was pruned): re-pend for a fresh dispatch.
      await markPending(db, intent._id, now());
      repended++;
      continue;
    }
    const state = await jobState(job);
    if (state === "completed") {
      await markDone(db, intent._id, now());
      settled++;
    } else if (state === "failed") {
      await markFailed(db, intent._id, "queue_failed", now());
      settled++;
    }
    // waiting/active/delayed -> leave (a slow retry is not a loss).
  }
  return { repended, settled, scanned: stuck.length };
}
