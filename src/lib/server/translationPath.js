// Shared translation execution path used by voice and group features.
//
// - DIRECT mode (queue disabled): calls the app's configured `translateText`.
// - QUEUE-ENABLED mode: first passes through the SAME global provider gate the
//   BullMQ worker uses (shared rate limit + Retry-After pause), so an in-process
//   caller can never bypass the worker's global provider limits. If Redis is not
//   reachable it falls back to the direct call (no global limiter exists then).
import { queueConfig } from "../queue/config.js";

export const makeTranslationRunner = ({ translateText, getRedis, now = () => Date.now() }) => {
  let ratelimitPromise = null;
  const loadRatelimit = () => {
    if (!ratelimitPromise) ratelimitPromise = import("../queue/ratelimit.js");
    return ratelimitPromise;
  };

  return async function runTranslation(text, source, target, options = {}) {
    const cfg = queueConfig();
    if (!cfg.enabled || !cfg.redisUrl) {
      return translateText(text, source, target, options);
    }
    let redis = null;
    try {
      redis = getRedis ? await getRedis() : null;
    } catch {
      redis = null;
    }
    if (!redis) {
      // Queue mode REQUIRES the shared gate. We refuse rather than silently
      // calling the provider and bypassing global limits.
      const error = new Error("Shared provider gate unavailable in this process.");
      error.code = "provider_gate_unavailable";
      throw error;
    }

    const rl = await loadRatelimit();
    const paused = await rl.providerPauseRemainingMs(redis);
    if (paused > 0) {
      const error = new Error("provider paused");
      error.code = "provider_paused";
      error.retryAfterMs = paused;
      throw error;
    }
    const slot = await rl.acquireProviderSlot(redis, {
      max: cfg.rateMax,
      durationMs: cfg.rateDurationMs,
    });
    if (!slot.allowed) {
      const error = new Error("provider rate limited");
      error.code = "provider_rate_limit";
      error.retryAfterMs = slot.retryAfterMs;
      throw error;
    }
    try {
      return await translateText(text, source, target, options);
    } catch (error) {
      if (error && error.code === "provider_rate_limit" && error.retryAfterMs) {
        await rl.setProviderPause(redis, { retryAfterMs: error.retryAfterMs });
      }
      throw error;
    }
  };
};

// BATCHED runner: the SAME global provider gate, but ONE slot covers the whole batch because it
// is ONE provider request (repeated `to=` parameters). Without this, a 50-person room would
// consume one shared slot per language for a single spoken snapshot.
export const makeBatchTranslationRunner = ({ translateMany, getRedis }) => {
  let ratelimitPromise = null;
  const loadRatelimit = () => {
    if (!ratelimitPromise) ratelimitPromise = import("../queue/ratelimit.js");
    return ratelimitPromise;
  };

  return async function runTranslationMany(text, source, targets, options = {}) {
    const cfg = queueConfig();
    if (!cfg.enabled || !cfg.redisUrl) {
      return translateMany(text, source, targets, options);
    }
    let redis = null;
    try {
      redis = getRedis ? await getRedis() : null;
    } catch {
      redis = null;
    }
    if (!redis) {
      // Same refusal policy as the single-language runner: never bypass the global gate.
      const error = new Error("Shared provider gate unavailable in this process.");
      error.code = "provider_gate_unavailable";
      throw error;
    }
    const rl = await loadRatelimit();
    const paused = await rl.providerPauseRemainingMs(redis);
    if (paused > 0) {
      const error = new Error("provider paused");
      error.code = "provider_paused";
      error.retryAfterMs = paused;
      throw error;
    }
    const slot = await rl.acquireProviderSlot(redis, {
      max: cfg.rateMax,
      durationMs: cfg.rateDurationMs,
    });
    if (!slot.allowed) {
      const error = new Error("provider rate limited");
      error.code = "provider_rate_limit";
      error.retryAfterMs = slot.retryAfterMs;
      throw error;
    }
    try {
      return await translateMany(text, source, targets, options);
    } catch (error) {
      if (error && error.code === "provider_rate_limit" && error.retryAfterMs) {
        await rl.setProviderPause(redis, { retryAfterMs: error.retryAfterMs });
      }
      throw error;
    }
  };
};
