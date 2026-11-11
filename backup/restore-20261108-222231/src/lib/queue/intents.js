// Durable translation "intents" (outbox). Persisted in MongoDB BEFORE any queue
// dispatch, so a MongoDB success is never lost if Redis enqueue fails. Job IDs
// are deterministic and never contain secrets or transcript text.
import { ObjectId } from "mongodb";

export const INTENT = {
  PENDING: "pending",
  DISPATCHED: "dispatched",
  DONE: "done",
  FAILED: "failed",
  SUPERSEDED: "superseded",
};

export const JOB_KIND = {
  TEXT: "TEXT",
  VOICE_LIVE: "VOICE_LIVE",
  VOICE_FINAL: "VOICE_FINAL",
  RETRY: "RETRY",
  GROUP_TURN: "GROUP_TURN",
};

// BullMQ priority: LOWER number = processed first (1 is highest).
export const KIND_PRIORITY = {
  [JOB_KIND.VOICE_FINAL]: 1,
  [JOB_KIND.GROUP_TURN]: 2,
  [JOB_KIND.RETRY]: 2,
  [JOB_KIND.VOICE_LIVE]: 5,
  [JOB_KIND.TEXT]: 10,
};

// Deterministic, BullMQ-compatible, and content-free.
export const buildJobId = (intentId) => `tr-${String(intentId)}`;

// Deterministic logical key so repeated create/reconcile calls never duplicate.
export const dedupeKeyFor = ({
  kind,
  messageId,
  sessionId,
  revision,
  claim,
  forState,
  groupId,
  turnId,
  language,
  mode,
  attempt,
}) => {
  switch (kind) {
    case JOB_KIND.TEXT:
      return `text:${String(messageId)}`;
    case JOB_KIND.VOICE_LIVE:
      return `vl:${sessionId}:${revision ?? 0}`;
    case JOB_KIND.VOICE_FINAL:
      return `vf:${sessionId}:${revision ?? 0}`;
    case JOB_KIND.RETRY:
      return `rt:${String(messageId)}:${forState ?? "f"}:${revision ?? 0}:${claim ?? "x"}`;
    case JOB_KIND.GROUP_TURN:
      // Deduplicate per (group, turn, language, revision, mode); the explicit
      // attempt identity lets an intentional retry create a new job.
      return `gt:${groupId}:${turnId}:${language}:${revision ?? 0}:${mode}:${attempt ?? 1}`;
    default:
      return `k:${kind}:${String(messageId)}`;
  }
};

const col = (db) => db.collection("translation_intents");

export async function createIntent(
  db,
  {
    kind,
    messageId = null,
    sessionId = null,
    revision = null,
    claim = null,
    forState = null,
    groupId = null,
    turnId = null,
    language = null,
    mode = null,
    attempt = 1,
    now = new Date(),
  }
) {
  const c = col(db);
  const rev = revision ?? 0;
  const dedupeKey = dedupeKeyFor({
    kind,
    messageId,
    sessionId,
    revision,
    claim,
    forState,
    groupId,
    turnId,
    language,
    mode,
    attempt,
  });

  // Revision-aware coalescing: an OLDER create can never supersede NEWER work.
  // - VOICE_FINAL is the authoritative result, so it supersedes live work at or
  //   BELOW its revision ($lte).
  // - VOICE_LIVE only supersedes strictly OLDER live work ($lt).
  if (kind === JOB_KIND.VOICE_LIVE || kind === JOB_KIND.VOICE_FINAL) {
    await c.updateMany(
      {
        sessionId,
        kind: JOB_KIND.VOICE_LIVE,
        status: { $in: [INTENT.PENDING, INTENT.DISPATCHED] },
        revision: kind === JOB_KIND.VOICE_FINAL ? { $lte: rev } : { $lt: rev },
      },
      { $set: { status: INTENT.SUPERSEDED, updatedAt: now } }
    );

    // A live intent that is older than a newer live intent, or that is covered
    // by an existing final for the session, is pointless.
    if (kind === JOB_KIND.VOICE_LIVE) {
      const newerLive = await c.findOne({
        sessionId,
        kind: JOB_KIND.VOICE_LIVE,
        status: { $in: [INTENT.PENDING, INTENT.DISPATCHED] },
        revision: { $gt: rev },
      });
      if (newerLive) return { ...newerLive, skipped: "stale_revision" };

      const coveredByFinal = await c.findOne({
        sessionId,
        kind: JOB_KIND.VOICE_FINAL,
        status: { $in: [INTENT.PENDING, INTENT.DISPATCHED] },
        revision: { $gte: rev },
      });
      if (coveredByFinal) return { ...coveredByFinal, skipped: "superseded_by_final" };
    }
  }

  const doc = {
    kind,
    messageId,
    sessionId,
    revision,
    claim,
    forState,
    groupId,
    turnId,
    language,
    mode,
    attempt,
    dedupeKey,
    status: INTENT.PENDING,
    createdAt: now,
    updatedAt: now,
  };

  // Idempotent upsert by logical key: a duplicate create is a no-op that returns
  // the existing record (even if it is already done/failed).
  return c.findOneAndUpdate(
    { dedupeKey },
    { $setOnInsert: doc },
    { upsert: true, returnDocument: "after" }
  );
}

// Dispatcher: bounded, age-ordered (FIFO) batch of pending intents.
export async function pendingBatch(db, limit, now = new Date()) {
  return col(db)
    .find({ status: INTENT.PENDING })
    .sort({ createdAt: 1 })
    .limit(limit)
    .toArray();
}

export async function markDispatched(db, intentId, now = new Date()) {
  return col(db).findOneAndUpdate(
    { _id: intentId, status: INTENT.PENDING },
    { $set: { status: INTENT.DISPATCHED, dispatchedAt: now, updatedAt: now } },
    { returnDocument: "after" }
  );
}

// Return a stuck intent to pending so a later dispatcher pass retries it.
export async function markPending(db, intentId, now = new Date()) {
  return col(db).findOneAndUpdate(
    { _id: intentId, status: INTENT.DISPATCHED },
    { $set: { status: INTENT.PENDING, updatedAt: now } },
    { returnDocument: "after" }
  );
}

export async function markDone(db, intentId, now = new Date()) {
  return col(db).findOneAndUpdate(
    { _id: intentId, status: { $in: [INTENT.PENDING, INTENT.DISPATCHED] } },
    { $set: { status: INTENT.DONE, updatedAt: now } },
    { returnDocument: "after" }
  );
}

export async function markFailed(db, intentId, errorCode, now = new Date()) {
  return col(db).findOneAndUpdate(
    { _id: intentId, status: { $in: [INTENT.PENDING, INTENT.DISPATCHED] } },
    { $set: { status: INTENT.FAILED, errorCode: errorCode || "unknown", updatedAt: now } },
    { returnDocument: "after" }
  );
}

export async function markSuperseded(db, intentId, now = new Date()) {
  return col(db).findOneAndUpdate(
    { _id: intentId, status: { $in: [INTENT.PENDING, INTENT.DISPATCHED] } },
    { $set: { status: INTENT.SUPERSEDED, updatedAt: now } },
    { returnDocument: "after" }
  );
}

// Mongo-only fallback recovery (used when the queue cannot be introspected).
export async function recoverStalled(db, stallMs, now = new Date()) {
  const cutoff = new Date(now.getTime() - stallMs);
  return col(db).updateMany(
    { status: INTENT.DISPATCHED, dispatchedAt: { $lt: cutoff } },
    { $set: { status: INTENT.PENDING, updatedAt: now } }
  );
}

export const getIntent = (db, intentId) =>
  col(db).findOne({
    _id: typeof intentId === "string" ? new ObjectId(intentId) : intentId,
  });

export const intentsCollection = (db) => col(db);
