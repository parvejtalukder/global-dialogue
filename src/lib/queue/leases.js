// Cross-worker coordination primitives backed by Redis.
//  - Global concurrency slots: a queue-GLOBAL ceiling across all workers
//    (BullMQ's own `concurrency` is per worker).
//  - Per-session execution leases: at most ONE translation per session across
//    every worker, with owner tokens, renewal, ownership-safe release, and a
//    monotonic FENCE used to reject stale results.
// All logic is written over a tiny Redis-like adapter so it can be unit-tested
// offline with an in-memory mock.

const SLOT_KEY = "gd:cc";
const leaseKey = (sessionId) => `gd:lease:${sessionId}`;
const fenceKey = (sessionId) => `gd:fence:${sessionId}`;

export const defaultToken = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// Pure: decide whether a global slot can be taken.
export const slotDecision = ({ active, max, earliestExpiry, now, leaseMs }) => {
  if (!max || max <= 0) return { acquired: true, retryAfterMs: 0 };
  if (active < max) return { acquired: true, retryAfterMs: 0 };
  const wait =
    earliestExpiry && earliestExpiry > now ? earliestExpiry - now : leaseMs;
  return { acquired: false, retryAfterMs: Math.max(1, wait) };
};

// Pure: a held lease is busy; retry after its remaining TTL (or a fallback).
export const leaseBusy = (pttl, fallbackMs = 1000) => ({
  acquired: false,
  fence: null,
  retryAfterMs: pttl && pttl > 0 ? pttl : fallbackMs,
});

export const isLeaseOwner = (value, owner) => value != null && value === owner;

// ---- global concurrency slots ----
export async function acquireGlobalSlot(
  redis,
  {
    key = SLOT_KEY,
    max,
    leaseMs,
    token = defaultToken(),
    now = Date.now(),
    classType = "lo",
    reserveHi = 0,
  }
) {
  if (!max || max <= 0) return { acquired: true, token, retryAfterMs: 0, classType };
  const hiKey = slotKeyFor(key, "hi");
  const loKey = slotKeyFor(key, "lo");
  await redis.zremrangebyscore(hiKey, 0, now); // purge crashed/expired holders
  await redis.zremrangebyscore(loKey, 0, now);
  const hi = await redis.zcard(hiKey);
  const lo = await redis.zcard(loKey);

  if (classType === "hi") {
    // High-priority work leaves `reserveHi` slots for non-high work.
    const hiLimit = Math.max(1, max - reserveHi);
    if (hi >= hiLimit) {
      return { acquired: false, token: null, retryAfterMs: await earliestSlotWait(redis, hiKey, now, leaseMs) };
    }
  } else if (hi + lo >= max) {
    return { acquired: false, token: null, retryAfterMs: await earliestSlotWait(redis, [hiKey, loKey], now, leaseMs) };
  }

  const target = classType === "hi" ? hiKey : loKey;
  await redis.zadd(target, now + leaseMs, token);
  await redis.pexpire(target, leaseMs + 1000);
  return { acquired: true, token, retryAfterMs: 0, classType };
}

export async function renewGlobalSlot(
  redis,
  { key = SLOT_KEY, token, leaseMs, classType = "lo", now = Date.now() }
) {
  const target = slotKeyFor(key, classType === "hi" ? "hi" : "lo");
  await redis.zadd(target, now + leaseMs, token);
  await redis.pexpire(target, leaseMs + 1000);
  return true;
}

export async function releaseGlobalSlot(redis, { key = SLOT_KEY, token }) {
  if (!token) return 0;
  const a = await redis.zrem(slotKeyFor(key, "hi"), token);
  const b = await redis.zrem(slotKeyFor(key, "lo"), token);
  return a + b;
}

const slotKeyFor = (key, cls) => `${key}:${cls}`;

const earliestSlotWait = async (redis, keys, now, leaseMs) => {
  const list = Array.isArray(keys) ? keys : [keys];
  let min = 0;
  for (const k of list) {
    const raw = await redis.zrange(k, 0, 0, "WITHSCORES");
    const exp = raw && raw.length >= 2 ? Number(raw[1]) : 0;
    if (exp > 0 && (min === 0 || exp < min)) min = exp;
  }
  const wait = min && min > now ? min - now : leaseMs;
  return Math.max(1, wait);
};

// ---- per-session execution leases ----
export async function acquireSessionLease(
  redis,
  { sessionId, owner, ttlMs, now = Date.now() }
) {
  const key = leaseKey(sessionId);
  const res = await redis.set(key, owner, "PX", ttlMs, "NX");
  if (res !== "OK" && res !== true) {
    const pttl = typeof redis.pttl === "function" ? await redis.pttl(key) : 0;
    return leaseBusy(pttl, 1000);
  }
  // Fence advances only for the winner: monotonic, per session.
  const fence = await redis.incr(fenceKey(sessionId));
  return { acquired: true, fence, retryAfterMs: 0 };
}

// Ownership-checked renewal: only the owner may extend the lease.
export async function renewSessionLease(
  redis,
  { sessionId, owner, ttlMs }
) {
  const key = leaseKey(sessionId);
  const current = await redis.get(key);
  if (!isLeaseOwner(current, owner)) return false;
  await redis.pexpire(key, ttlMs);
  return true;
}

// Ownership-safe release: only delete the lease if WE still own it.
export async function releaseSessionLease(redis, { sessionId, owner }) {
  const key = leaseKey(sessionId);
  if (typeof redis.eval === "function") {
    const released = await redis.eval(
      "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end",
      1,
      key,
      owner
    );
    return Number(released) === 1;
  }
  const current = await redis.get(key);
  if (!isLeaseOwner(current, owner)) return false;
  await redis.del(key);
  return true;
}

export async function getSessionFence(redis, sessionId) {
  const raw = await redis.get(fenceKey(sessionId));
  const value = Number(raw);
  return Number.isFinite(value) ? value : 0;
}

export { SLOT_KEY, leaseKey, fenceKey };
