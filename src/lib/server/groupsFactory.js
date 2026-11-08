// Wires the group service to the real dependencies (DB, translator, Socket.IO,
// shared provider gate, and the process group limiter).
//
// NOTE: this module deliberately does NOT import the queue/redis modules (their
// optional deps are not bundled into the app). In DIRECT mode translation uses
// the configured `translateText`. With the queue ENABLED, group translation
// enqueues durable GROUP_TURN intents (see groups.js) and NEVER calls a provider
// from the app route; the dispatcher+worker translate them out-of-band. The
// `runTranslation` runner is retained only for the direct path.
import { getDB } from "./db.js";
import { translateText } from "./translate.js";
import { getIO } from "./socket.js";
import { createGroupService } from "./groups.js";
import { makeTranslationRunner } from "./translationPath.js";
import { makeGroupLimiter } from "./groupLimits.js";

const groupLimiter = makeGroupLimiter();
const runTranslation = makeTranslationRunner({ translateText });

export const groupService = () =>
  createGroupService({
    getDB,
    translateText,
    getIO,
    runTranslation,
    rateLimit: (args) => groupLimiter.check(args),
  });

