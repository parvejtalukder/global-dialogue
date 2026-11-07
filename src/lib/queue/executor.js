// App-facing boundary. When the queue is DISABLED (default) the caller's `direct`
// path runs unchanged (current behavior). When ENABLED, the request ONLY persists
// a durable intent — it never calls the provider directly, so there is no silent
// fallback to unlimited provider calls when Redis is unavailable.
import { queueConfig } from "./config.js";

export const queueEnabled = () => queueConfig().enabled;

export async function requestTranslation(intent, { direct } = {}) {
  if (!queueEnabled()) {
    if (typeof direct === "function") return direct();
    return { outcome: "disabled" };
  }
  const { getDB } = await import("../server/db.js");
  const { createIntent } = await import("./intents.js");
  const { setMessageQueueState } = await import("./reconcile.js");
  const db = await getDB();
  const created = await createIntent(db, intent);
  // The message marker (written atomically with the message) can now be closed.
  if (intent.messageId) {
    await setMessageQueueState(db, intent.messageId, "queued").catch(() => {});
  }
  return created;
}
