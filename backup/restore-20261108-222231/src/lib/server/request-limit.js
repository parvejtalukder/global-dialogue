// Server-enforced operational limits. The frequency limiter is process-local
// (best-effort, cheap); the cross-worker PROVIDER limiter lives in
// queue/ratelimit.js. No message content is stored or logged here.
const WINDOW_MS = Number(process.env.REQUEST_WINDOW_MS || 60000);
const REQUEST_MAX = Number(process.env.REQUEST_MAX_PER_WINDOW || 60);

export const MAX_MESSAGE_LENGTH = Number(process.env.MAX_MESSAGE_LENGTH || 4000);
export const MAX_ACTIVE_SESSIONS = Number(process.env.MAX_ACTIVE_SESSIONS || 3);
export const MAX_SESSION_MS = Number(process.env.MAX_SESSION_MS || 10 * 60 * 1000);

const buckets = new Map();

export const checkRequestLimit = ({
  userId,
  max = REQUEST_MAX,
  windowMs = WINDOW_MS,
  now = Date.now(),
}) => {
  const key = String(userId);
  const entry = buckets.get(key);
  if (!entry || now - entry.start >= windowMs) {
    buckets.set(key, { start: now, count: 1 });
    return { allowed: true, retryAfterMs: 0 };
  }
  entry.count += 1;
  if (entry.count > max) {
    return { allowed: false, retryAfterMs: windowMs - (now - entry.start) };
  }
  return { allowed: true, retryAfterMs: 0 };
};
