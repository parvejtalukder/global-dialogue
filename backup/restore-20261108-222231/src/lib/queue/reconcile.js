// Reconciliation: closes the gap between persisting the message and creating a
// SEPARATE durable intent. The message carries a `translationQueue` marker that
// is written ATOMICALLY with the message insert / state change; this scan
// creates the durable intent for any marker still `pending` (e.g. after a crash
// between the two writes), idempotently (createIntent upserts by dedupeKey).
import { JOB_KIND, createIntent } from "./intents.js";

export async function setMessageQueueState(
  db,
  messageId,
  state,
  now = new Date()
) {
  return db
    .collection("messages")
    .findOneAndUpdate(
      { _id: messageId },
      { $set: { "translationQueue.state": state, "translationQueue.updatedAt": now } },
      { returnDocument: "after" }
    );
}

export async function reconcileIntents({
  db,
  graceMs = 0,
  limit = 100,
  now = () => new Date(),
}) {
  const messages = db.collection("messages");
  const cutoff = new Date(now().getTime() - graceMs);

  const pending = await messages
    .find({
      "translationQueue.state": "pending",
      "translationQueue.updatedAt": { $lte: cutoff },
    })
    .sort({ "translationQueue.updatedAt": 1 })
    .limit(limit)
    .toArray();

  let created = 0;
  for (const m of pending) {
    const q = m.translationQueue || {};
    const kind = q.kind || JOB_KIND.TEXT;
    try {
      await createIntent(db, {
        kind,
        messageId: m._id,
        sessionId: q.sessionId ?? m.sessionId ?? null,
        revision: q.revision ?? m.transcriptRevision ?? null,
        claim: q.claim ?? null,
        forState: q.forState ?? (kind === JOB_KIND.TEXT ? "text" : "final"),
      });
      // Flip the marker; the durable intent is now the source of truth.
      await messages.findOneAndUpdate(
        { _id: m._id, "translationQueue.state": "pending" },
        { $set: { "translationQueue.state": "queued", "translationQueue.updatedAt": now() } }
      );
      created++;
    } catch {
      // Leave the marker pending so a later pass retries.
    }
  }

  return { scanned: pending.length, created };
}
