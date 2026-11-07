// Live voice→translated session service.
//
// ONE session -> ONE message document (in `messages`), mutated progressively.
// State transitions that matter are enforced ATOMICALLY in MongoDB via guarded
// `findOneAndUpdate` queries (never read-check-write), so concurrent updates and
// late/duplicate translation results cannot corrupt the document.
//
// Field ownership is defined ONCE, here:
//   transcript and translation have SEPARATE revisions:
//     transcriptRevision / transcript.revision     -> newest recognized text
//     translation.revision / translation.forState  -> which transcript it translates
//   So untranslated text (translation.status !== "done") can never be mistaken
//   for a completed translation of a newer revision.
import { ObjectId } from "mongodb";
import { startTrace } from "./trace.js";
import { queueConfig } from "../queue/config.js";

export const LIVE_STATE = {
  LIVE: "live",
  FINALIZING: "finalizing",
  FINAL: "final",
  INTERRUPTED: "interrupted",
  FAILED: "failed",
};

export const LIVE_MAX_TEXT = 4000; // bounds transcript size

// Server-side translation coalescing: at most ONE active translation per session
// per server process. Live tasks coalesce to the newest snapshot; a final task
// always takes priority over queued live tasks. (Single-process assumption, as
// with the existing in-memory Socket.IO map.)
const inFlight = new Map();

// A claim id tags each finalize/retry/correct attempt so a superseded provider
// result can never be written over a newer attempt.
const claimId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
const MAX_TRANSLATION_ATTEMPTS = 5;

export const publicLiveMessage = (doc) => ({
  _id: String(doc._id),
  sessionId: doc.sessionId,
  senderId: String(doc.senderId),
  receiverId: String(doc.receiverId),
  kind: "live",
  inputType: "voice",
  liveState: doc.liveState,
  transcriptRevision: doc.transcriptRevision,
  transcript: doc.transcript,
  translation: doc.translation,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
});

export const createLiveService = ({ getDB, translateText, getIO, now = () => new Date() }) => {
  const messages = async () => (await getDB()).collection("messages");

  const emit = (doc) => {
    const io = getIO && getIO();
    if (!io) return;
    io.to([`user:${doc.receiverId}`, `user:${doc.senderId}`]).emit(
      "liveMessage",
      publicLiveMessage(doc)
    );
  };

  // Message-embedded outbox marker. Written ATOMICALLY with the terminal voice
  // transitions so a crash before the separate durable intent exists is
  // reconciled (queue/reconcile.js). Disabled mode writes nothing.
  const queueMarker = (kind, extra = {}) =>
    queueConfig().enabled
      ? {
          translationQueue: {
            state: "pending",
            kind,
            ...extra,
            updatedAt: new Date(),
          },
        }
      : {};

  async function startSession({
    sender,
    receiverId,
    sessionId,
    senderLanguage,
    receiverLanguage,
  }) {
    const col = await messages();
    const ts = now();
    const doc = await col.findOneAndUpdate(
      { sessionId, senderId: sender._id },
      {
        $setOnInsert: {
          kind: "live",
          inputType: "voice",
          sessionId,
          senderId: sender._id,
          receiverId: new ObjectId(receiverId),
          liveState: LIVE_STATE.LIVE,
          transcriptRevision: 0,
          transcript: {
            originalText: "",
            senderLanguage,
            receiverLanguage,
            revision: 0,
          },
          translation: {
            translatedText: null,
            revision: 0,
            forState: "live",
            status: "idle",
            attempt: 0,
          },
          createdAt: ts,
          updatedAt: ts,
        },
      },
      { upsert: true, returnDocument: "after" }
    );
    emit(doc);
    return doc;
  }

  async function applySnapshot({ senderId, sessionId, revision, originalText }) {
    const col = await messages();
    const ts = now();

    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: LIVE_STATE.LIVE,
        transcriptRevision: { $lt: revision },
      },
      {
        $set: {
          "transcript.originalText": originalText,
          "transcript.revision": revision,
          transcriptRevision: revision,
          updatedAt: ts,
        },
      },
      { returnDocument: "after" }
    );

    if (updated) {
      emit(updated);
      scheduleTranslation(sessionId, {
        revision,
        text: originalText,
        forState: "live",
        senderLanguage: updated.transcript.senderLanguage,
        receiverLanguage: updated.transcript.receiverLanguage,
      });
      return { outcome: "accepted", doc: updated };
    }

    // Classify without writing (the atomic guard above is the source of truth).
    const doc = await col.findOne({ sessionId });
    if (!doc) return { outcome: "not_found" };
    if (String(doc.senderId) !== String(senderId)) return { outcome: "forbidden" };
    if (doc.liveState !== LIVE_STATE.LIVE) {
      return { outcome: "not_live", state: doc.liveState, doc };
    }
    if (doc.transcriptRevision === revision) {
      const same = doc.transcript && doc.transcript.originalText === originalText;
      return { outcome: same ? "idempotent" : "conflict", doc };
    }
    return { outcome: "stale", doc };
  }

  async function applyTranslation({
    sessionId,
    revision,
    forState,
    translatedText,
    status,
    claim,
    errorCode,
    owner,
  }) {
    const col = await messages();
    const ts = now();
    // Ownership is part of the ATOMIC commit filter, so a superseded worker's
    // result can never be written once a newer worker has claimed execution.
    const ownerFilter = owner ? { "translation.executionOwner": owner } : {};
    let updated;
    if (forState === "final") {
      const set = {
        "translation.forState": "final",
        "translation.status": status,
        "translation.finalizedAt": ts,
        updatedAt: ts,
        liveState: status === "done" ? LIVE_STATE.FINAL : LIVE_STATE.FAILED,
      };
      if (status === "done") {
        set["translation.translatedText"] = translatedText;
        set["translation.revision"] = revision;
      } else {
        // Preserve the PRIOR readable translation; record the failure safely.
        set["translation.errorCode"] = errorCode || "unknown";
        set["translation.failedRevision"] = revision;
      }
      // Only the attempt that still holds the claim AND ownership may finalize.
      updated = await col.findOneAndUpdate(
        { sessionId, liveState: LIVE_STATE.FINALIZING, "translation.claim": claim, ...ownerFilter },
        { $set: set },
        { returnDocument: "after" }
      );
    } else {
      const set = { "translation.forState": "live", updatedAt: ts };
      if (status === "done") {
        set["translation.translatedText"] = translatedText;
        set["translation.revision"] = revision;
        set["translation.status"] = "done";
      } else {
        set["translation.errorCode"] = errorCode || "unknown";
        set["translation.failedRevision"] = revision;
        set["translation.status"] = "failed";
      }
      // Live: only while still live, strictly newer than the stored revision,
      // and (when fencing is on) still owned by this execution.
      updated = await col.findOneAndUpdate(
        { sessionId, liveState: LIVE_STATE.LIVE, "translation.revision": { $lt: revision }, ...ownerFilter },
        { $set: set },
        { returnDocument: "after" }
      );
    }
    if (updated) emit(updated);
    return updated;
  }

  // Atomically (re)assign execution ownership for a session. Because the OWNER
  // is part of the result-commit filter, a newer worker's token makes any OLDER
  // attempt's guarded write fail AT COMMIT — this is the atomic result fence.
  async function claimExecution({ sessionId, owner }) {
    const col = await messages();
    return col.findOneAndUpdate(
      { sessionId, liveState: { $in: [LIVE_STATE.LIVE, LIVE_STATE.FINALIZING] } },
      { $set: { "translation.executionOwner": owner, updatedAt: now() } },
      { returnDocument: "after" }
    );
  }

  async function finalizeSession({ senderId, sessionId, revision, originalText }) {
    const col = await messages();
    const ts = now();
    const claim = claimId();

    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: LIVE_STATE.LIVE,
        transcriptRevision: { $lte: revision },
      },
      {
        $set: {
          liveState: LIVE_STATE.FINALIZING,
          "transcript.originalText": originalText,
          "transcript.revision": revision,
          transcriptRevision: revision,
          "translation.claim": claim,
          "translation.forState": "live",
          "translation.status": "pending",
          ...queueMarker("VOICE_FINAL", { sessionId, revision, claim, forState: "final" }),
          updatedAt: ts,
        },
      },
      { returnDocument: "after" }
    );

    if (updated) {
      emit(updated);
      scheduleTranslation(sessionId, {
        revision,
        text: originalText,
        forState: "final",
        claim,
        senderLanguage: updated.transcript.senderLanguage,
        receiverLanguage: updated.transcript.receiverLanguage,
      });
      return { outcome: "finalizing", doc: updated };
    }

    const doc = await col.findOne({ sessionId });
    if (!doc) return { outcome: "not_found" };
    if (String(doc.senderId) !== String(senderId)) return { outcome: "forbidden" };
    const same =
      doc.transcriptRevision === revision &&
      doc.transcript &&
      doc.transcript.originalText === originalText;
    if (doc.liveState === LIVE_STATE.FINAL) {
      return { outcome: same ? "idempotent_final" : "terminal", doc };
    }
    if (doc.liveState === LIVE_STATE.FAILED) {
      if (!same) return { outcome: "terminal", doc };
      // Retry the FINAL translation on the SAME document (never a new message).
      const claim2 = claimId();
      const retried = await col.findOneAndUpdate(
        { sessionId, senderId, liveState: LIVE_STATE.FAILED },
        {
          $set: {
            liveState: LIVE_STATE.FINALIZING,
            "translation.claim": claim2,
            "translation.forState": "live",
            "translation.status": "pending",
            ...queueMarker("VOICE_FINAL", { sessionId, revision, claim: claim2, forState: "final" }),
            updatedAt: ts,
          },
        },
        { returnDocument: "after" }
      );
      if (!retried) return { outcome: "idempotent_final", doc };
      emit(retried);
      scheduleTranslation(sessionId, {
        revision,
        text: originalText,
        forState: "final",
        claim: claim2,
        senderLanguage: retried.transcript.senderLanguage,
        receiverLanguage: retried.transcript.receiverLanguage,
      });
      return { outcome: "finalizing", doc: retried };
    }
    if (doc.liveState === LIVE_STATE.FINALIZING) {
      return { outcome: same ? "idempotent_finalizing" : "conflict", doc };
    }
    if (doc.liveState === LIVE_STATE.INTERRUPTED) {
      return { outcome: "interrupted", doc };
    }
    return { outcome: same ? "idempotent" : "stale", doc };
  }

  async function interruptSession({ senderId, sessionId }) {
    const col = await messages();
    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: { $in: [LIVE_STATE.LIVE, LIVE_STATE.FINALIZING] },
      },
      { $set: { liveState: LIVE_STATE.INTERRUPTED, updatedAt: now() } },
      { returnDocument: "after" }
    );
    if (updated) emit(updated);
    return updated;
  }

  // Sender-only retry of a FAILED final translation on the SAME message.
  async function retryTranslation({ senderId, sessionId }) {
    const col = await messages();
    const ts = now();
    const claim = claimId();
    const retried = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: LIVE_STATE.FAILED,
        "translation.attempt": { $lt: MAX_TRANSLATION_ATTEMPTS },
      },
      {
        $set: {
          liveState: LIVE_STATE.FINALIZING,
          "translation.claim": claim,
          "translation.forState": "live",
          "translation.status": "retrying",
          "translation.retrying": true,
          // Durable recovery marker written in the SAME atomic update as the
          // retry state transition (no gap). The reconciler resolves the
          // revision from the message's authoritative transcriptRevision.
          ...queueMarker("VOICE_FINAL", { sessionId, claim, forState: "final" }),
          updatedAt: ts,
        },
        $inc: { "translation.attempt": 1 },
      },
      { returnDocument: "after" }
    );
    if (retried) {
      emit(retried);
      scheduleTranslation(sessionId, {
        revision: retried.transcriptRevision,
        text: retried.transcript.originalText,
        forState: "final",
        claim,
        senderLanguage: retried.transcript.senderLanguage,
        receiverLanguage: retried.transcript.receiverLanguage,
      });
      return { outcome: "finalizing", doc: retried };
    }
    const doc = await col.findOne({ sessionId });
    if (!doc) return { outcome: "not_found" };
    if (String(doc.senderId) !== String(senderId)) return { outcome: "forbidden" };
    if (doc.liveState === LIVE_STATE.FINAL) return { outcome: "idempotent_final", doc };
    if (doc.liveState === LIVE_STATE.FINALIZING) return { outcome: "in_progress", doc };
    const attempts = (doc.translation && doc.translation.attempt) || 0;
    if (attempts >= MAX_TRANSLATION_ATTEMPTS) return { outcome: "retry_exhausted", doc };
    return { outcome: "not_retryable", doc };
  }

  // Sender-only transcript correction on the SAME message (bumps the revision so
  // older translation results can never overwrite the corrected version).
  async function correctTranscript({ senderId, sessionId, revision, originalText }) {
    const col = await messages();
    const ts = now();
    const claim = claimId();
    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: { $in: [LIVE_STATE.FINAL, LIVE_STATE.FAILED, LIVE_STATE.INTERRUPTED] },
        transcriptRevision: { $lt: revision },
      },
      {
        $set: {
          "transcript.originalText": originalText,
          "transcript.revision": revision,
          transcriptRevision: revision,
          corrected: true,
          liveState: LIVE_STATE.FINALIZING,
          "translation.claim": claim,
          "translation.forState": "live",
          "translation.status": "pending",
          ...queueMarker("VOICE_FINAL", { sessionId, revision, claim, forState: "final" }),
          updatedAt: ts,
        },
      },
      { returnDocument: "after" }
    );
    if (updated) {
      emit(updated);
      scheduleTranslation(sessionId, {
        revision,
        text: originalText,
        forState: "final",
        claim,
        senderLanguage: updated.transcript.senderLanguage,
        receiverLanguage: updated.transcript.receiverLanguage,
      });
      return { outcome: "finalizing", doc: updated };
    }
    const doc = await col.findOne({ sessionId });
    if (!doc) return { outcome: "not_found" };
    if (String(doc.senderId) !== String(senderId)) return { outcome: "forbidden" };
    if (doc.transcriptRevision >= revision) return { outcome: "stale", doc };
    return { outcome: "not_correctable", doc };
  }

  async function listActive({ senderId }) {
    const col = await messages();
    return col
      .find({
        kind: "live",
        senderId,
        liveState: { $in: [LIVE_STATE.LIVE, LIVE_STATE.FINALIZING] },
      })
      .sort({ updatedAt: -1 })
      .limit(5)
      .toArray();
  }

  async function getSession({ senderId, sessionId }) {
    const col = await messages();
    const doc = await col.findOne({ sessionId });
    if (!doc) return null;
    const uid = String(senderId);
    if (String(doc.senderId) !== uid && String(doc.receiverId) !== uid) return null;
    return doc;
  }

  // Server-side stale-session recovery (best-effort; NOT relied on for the
  // correctness of a live session). Marks long-idle "live" sessions interrupted.
  async function recoverStale({ maxIdleMs = 120000 } = {}) {
    const col = await messages();
    const cutoff = new Date(now().getTime() - maxIdleMs);
    await col.updateMany(
      { kind: "live", liveState: LIVE_STATE.LIVE, updatedAt: { $lt: cutoff } },
      { $set: { liveState: LIVE_STATE.INTERRUPTED, updatedAt: now() } }
    );
  }

  // ---- translation scheduling ----
  // When TRANSLATION_QUEUE is enabled, translation work leaves this process as a
  // durable MongoDB intent (the dispatcher hands it to workers). Otherwise the
  // in-process coalescer below runs translation directly (current behavior).
  async function enqueueLiveIntent(sessionId, task) {
    try {
      const [{ createIntent, JOB_KIND }, db] = await Promise.all([
        import("../queue/intents.js"),
        getDB(),
      ]);
      const session = await db.collection("messages").findOne({ sessionId });
      if (!session) return;
      await createIntent(db, {
        kind:
          task.forState === "final"
            ? JOB_KIND.VOICE_FINAL
            : JOB_KIND.VOICE_LIVE,
        messageId: session._id,
        sessionId,
        revision: task.revision,
        claim: task.claim || null,
        forState: task.forState,
      });
    } catch {
      // Durable outbox elsewhere covers retries; the request path never falls
      // back to a direct provider call.
    }
  }

  // ---- server-side coalescer: one active translation per session ----
  function scheduleTranslation(sessionId, task) {
    if (queueConfig().enabled) {
      void enqueueLiveIntent(sessionId, task);
      return;
    }
    const entry = inFlight.get(sessionId);
    if (!entry) {
      const e = { queued: null, final: null };
      inFlight.set(sessionId, e);
      void run(sessionId, e, task);
      return;
    }
    if (task.forState === "final") entry.final = task; // finalization has priority
    else entry.queued = task; // newest live snapshot wins
  }

  async function run(sessionId, entry, firstTask) {
    let task = firstTask;
    while (task) {
      const t = startTrace("live.translate");
      t.mark("provider_start");
      const hasText = typeof task.text === "string" && task.text.trim().length > 0;
      let translatedText = "";
      let status = "done";
      let errorCode = null;
      if (hasText) {
        try {
          translatedText = await translateText(
            task.text,
            task.senderLanguage,
            task.receiverLanguage,
            { mode: task.forState === "live" ? "live" : "final" }
          );
        } catch (e) {
          status = "failed";
          errorCode = (e && e.code) || "provider_error";
        }
      }
      t.mark("provider_done");
      try {
        await applyTranslation({
          sessionId,
          revision: task.revision,
          forState: task.forState,
          translatedText: status === "done" ? translatedText : null,
          status,
          claim: task.claim,
          errorCode,
        });
      } catch {
        // Persistence failure: leave the document non-terminal for recovery/retry.
      }
      t.mark("persist");
      t.end();
      const next = entry.final || entry.queued;
      entry.final = null;
      entry.queued = null;
      task = next;
    }
    inFlight.delete(sessionId);
  }

  return {
    startSession,
    applySnapshot,
    applyTranslation,
    claimExecution,
    finalizeSession,
    interruptSession,
    retryTranslation,
    correctTranscript,
    getSession,
    listActive,
    recoverStale,
  };
};
