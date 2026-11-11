// Process-local sliding-window limiter for GROUP actions, keyed by
// action+group+user. Bounds joins/hands/floor/updates/history abuse.
//
// Stop/revoke actions (end turn, interrupt) are intentionally NOT routed through
// this limiter so they always succeed under load. The recording heartbeat is a
// transport-level signal and is also excluded.
export const DEFAULT_GROUP_LIMITS = {
  join: { max: 5, windowMs: 60000 },
  hand: { max: 20, windowMs: 60000 },
  floor: { max: 30, windowMs: 60000 },
  update: { max: 120, windowMs: 60000 },
  history: { max: 5, windowMs: 60000 },
};

export const makeGroupLimiter = (overrides = {}) => {
  const limits = { ...DEFAULT_GROUP_LIMITS, ...overrides };
  const buckets = new Map();
  return {
    check({ action, userId, groupId, now = Date.now() }) {
      const cfg = limits[action];
      if (!cfg) return { allowed: true, retryAfterMs: 0 };
      const key = `${action}:${groupId}:${userId}`;
      const entry = buckets.get(key);
      if (!entry || now - entry.start >= cfg.windowMs) {
        buckets.set(key, { start: now, count: 1 });
        return { allowed: true, retryAfterMs: 0 };
      }
      entry.count += 1;
      if (entry.count > cfg.max) {
        return { allowed: false, retryAfterMs: cfg.windowMs - (now - entry.start) };
      }
      return { allowed: true, retryAfterMs: 0 };
    },
    reset() {
      buckets.clear();
    },
  };
};

// Redis-backed SHARED limiter: atomic INCR + EXPIRE, so independent service
// instances enforce ONE combined budget (the same Redis the queue uses).
//
// IMPORTANT: without a Redis client this falls back to the process-local limiter
// above, which is NOT deployment-wide. Shared enforcement is only effective when
// a `getRedis` getter is provided (worker/Daemon/queue-enabled deployment). The
// Next.js app route deliberately does not bundle the queue/redis module, so the
// app currently enforces per-process limits (see docs/groups.md).
export const makeSharedGroupLimiter = (
  getRedis,
  { limits = DEFAULT_GROUP_LIMITS, keyPrefix = "gd:group:rl" } = {}
) => {
  const local = makeGroupLimiter(limits);
  return {
    async check({ action, userId, groupId, now = Date.now() }) {
      const cfg = limits[action];
      if (!cfg) return { allowed: true, retryAfterMs: 0 };
      let redis = null;
      try {
        redis = getRedis ? await getRedis() : null;
      } catch {
        redis = null;
      }
      if (!redis) return local.check({ action, userId, groupId, now });

      const window = Math.floor(now / cfg.windowMs);
      const redisKey = `${keyPrefix}:${action}:${groupId}:${userId}:${window}`;
      const count = await redis.incr(redisKey);
      if (count === 1) await redis.pexpire(redisKey, cfg.windowMs + 1000);
      if (count > cfg.max) {
        return { allowed: false, retryAfterMs: (window + 1) * cfg.windowMs - now };
      }
      return { allowed: true, retryAfterMs: 0 };
    },
    reset() {
      local.reset();
    },
  };
};

