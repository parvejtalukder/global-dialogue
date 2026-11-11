// Wires the group service to the real dependencies (DB, translator, Socket.IO,
// shared provider gate, and the group request limiter).
//
// LIMITS: the shared (cross-instance) limiter is used whenever a Redis client is
// available; otherwise it falls back to the PROCESS-LOCAL limiter, which is NOT
// deployment-wide (documented in docs/groups.md). Stop/revoke paths never consult
// the limiter.
import { getDB } from "./db.js";
import { translateText } from "./translate.js";
import { getIO } from "./socket.js";
import { createGroupService } from "./groups.js";
import { makeTranslationRunner } from "./translationPath.js";
import { makeSharedGroupLimiter } from "./groupLimits.js";
import { getSharedRedisClient } from "./realtimeInit.js";

// `getRedis` is resolved lazily at call time: the Redis client is attached during
// realtime initialization, which may complete after this module loads.
const groupLimiter = makeSharedGroupLimiter(async () => getSharedRedisClient());
const runTranslation = makeTranslationRunner({ translateText });

export const groupService = () =>
  createGroupService({
    getDB,
    translateText,
    getIO,
    runTranslation,
    rateLimit: (args) => groupLimiter.check(args),
  });

