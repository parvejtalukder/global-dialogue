// Shared (cross-worker) provider rate limiting backed by Redis, so separate
// workers/queues cannot independently exceed a shared provider quota.
export async function acquireProviderSlot(
  redis,
  { key = "gd:provider:rl", max, durationMs, now = Date.now() } = {}
) {
  if (!max || max <= 0) return { allowed: true, retryAfterMs: 0 };
  const window = Math.floor(now / durationMs);
  const redisKey = `${key}:${window}`;
  const count = await redis.incr(redisKey);
  if (count === 1) {
    await redis.pexpire(redisKey, durationMs + 1000);
  }
  if (count > max) {
    const retryAfterMs = (window + 1) * durationMs - now;
    return { allowed: false, retryAfterMs: Math.max(0, retryAfterMs) };
  }
  return { allowed: true, retryAfterMs: 0 };
}

// Pure: a pause must only ever LENGTHEN. A shorter concurrent pause is ignored.
export const shouldExtendPause = (currentUntil, proposedUntil) =>
  Number.isFinite(proposedUntil) && proposedUntil > (currentUntil || 0);

// Lua: set the pause only if the proposed deadline is later than the stored one.
const EXTEND_PAUSE_LUA = `local cur = tonumber(redis.call('GET', KEYS[1]) or '0')
local want = tonumber(ARGV[1])
if want > cur then
  local ptl = want - tonumber(ARGV[2])
  if ptl < 1 then ptl = 1 end
  redis.call('SET', KEYS[1], tostring(want), 'PX', ptl)
  return 1
end
return 0`;

export async function setProviderPause(
  redis,
  { key = "gd:provider:pause", retryAfterMs, now = Date.now() } = {}
) {
  if (!retryAfterMs || retryAfterMs <= 0) return false;
  const proposedUntil = now + retryAfterMs;

  if (typeof redis.eval === "function") {
    // Atomic extend-only: never shrink an existing (longer) pause.
    const res = await redis.eval(
      EXTEND_PAUSE_LUA,
      1,
      key,
      String(proposedUntil),
      String(now)
    );
    return Number(res) === 1;
  }

  // Fallback: read, then set only if it lengthens the pause.
  const current = Number(await redis.get(key)) || 0;
  if (!shouldExtendPause(current, proposedUntil)) return false;
  await redis.set(key, String(proposedUntil), "PX", Math.ceil(proposedUntil - now));
  return true;
}

export async function providerPauseRemainingMs(
  redis,
  { key = "gd:provider:pause", now = Date.now() } = {}
) {
  const value = await redis.get(key);
  if (!value) return 0;
  const until = Number(value);
  return Number.isFinite(until) ? Math.max(0, until - now) : 0;
}
