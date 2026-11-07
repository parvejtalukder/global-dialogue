// Shared translation-queue configuration. No secrets are logged anywhere here.
export const TRANSLATION_QUEUE_NAME = "translation";

export const queueConfig = () => ({
  // OFF by default: the app keeps its current in-process behavior unless opted in.
  enabled: process.env.TRANSLATION_QUEUE === "1",
  // Maintenance/drain: stop admitting NEW queue work (existing work drains).
  // Works via env for the app process even before Redis is reachable.
  maintenanceEnv: process.env.QUEUE_MAINTENANCE === "1",
  redisUrl: process.env.REDIS_URL || null,
  prefix: process.env.QUEUE_PREFIX || "gd",
  // Global (shared across workers) provider limits.
  concurrency: Number(process.env.QUEUE_CONCURRENCY || 4),
  // Queue-GLOBAL concurrency ceiling (Redis semaphore, across ALL workers).
  globalConcurrency: Number(process.env.QUEUE_GLOBAL_CONCURRENCY || 4),
  // Slots ALWAYS kept free for ordinary (non-high) work, so sustained
  // finalization traffic cannot starve text at execution time.
  reservedForText: Number(process.env.QUEUE_RESERVED_FOR_TEXT || 1),
  // Aging: waiting raises a job's precedence one step per interval (bounded wait).
  agingStepMs: Number(process.env.QUEUE_AGING_STEP_MS || 30000),
  globalSlotLeaseMs: Number(process.env.QUEUE_SLOT_LEASE_MS || 120000),
  // Per-session execution lease (cross-worker).
  sessionLeaseTtlMs: Number(process.env.QUEUE_LEASE_TTL_MS || 60000),
  sessionLeaseRenewMs: Number(process.env.QUEUE_LEASE_RENEW_MS || 20000),
  rateMax: Number(process.env.QUEUE_RATE_MAX || 20),
  rateDurationMs: Number(process.env.QUEUE_RATE_DURATION_MS || 60000),
  maxAttempts: Number(process.env.QUEUE_MAX_ATTEMPTS || 4),
  // Retention/cleanup for completed and failed jobs.
  retentionCompleted: Number(process.env.QUEUE_RETENTION_COMPLETED || 200),
  retentionFailed: Number(process.env.QUEUE_RETENTION_FAILED || 500),
  // Dispatcher batch size per pass.
  dispatchBatch: Number(process.env.QUEUE_DISPATCH_BATCH || 50),
  // Stalled-dispatch recovery threshold.
  dispatchStallMs: Number(process.env.QUEUE_DISPATCH_STALL_MS || 30000),
  // Reconciliation of message-embedded intents (closes the save->intent gap).
  reconcileIntervalMs: Number(process.env.QUEUE_RECONCILE_INTERVAL_MS || 15000),
  reconcileGraceMs: Number(process.env.QUEUE_RECONCILE_GRACE_MS || 5000),
  reconcileBatch: Number(process.env.QUEUE_RECONCILE_BATCH || 100),
});
