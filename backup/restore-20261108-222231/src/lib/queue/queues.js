// BullMQ queue factory (lazy import; only used when the queue is enabled).
import { queueConfig, TRANSLATION_QUEUE_NAME } from "./config.js";
import { getRedis } from "./redis.js";

let queue = null;

export async function getQueue() {
  if (queue) return queue;
  const cfg = queueConfig();
  const specifier = "bullmq"; // optional dep: do not resolve at build time
  const { Queue } = await import(specifier);
  const connection = await getRedis();
  queue = new Queue(TRANSLATION_QUEUE_NAME, {
    connection,
    prefix: cfg.prefix,
    defaultJobOptions: {
      attempts: cfg.maxAttempts,
      backoff: { type: "exponential", delay: 2000 },
      removeOnComplete: { count: cfg.retentionCompleted },
      removeOnFail: { count: cfg.retentionFailed },
    },
  });
  return queue;
}
