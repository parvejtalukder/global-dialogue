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
import { logTranslationOutcome } from "./translateDiagnostics.js";
import { queueConfig } from "../queue/config.js";

export const LIVE_STATE = {
  LIVE: "live",
  FINALIZING: "finalizing",
  FINAL: "final",
  INTERRUPTED: "interrupted",
  FAILED: "failed",
  // Explicit NO-SPEECH outcome: the recording produced no usable text, so NO
  // provider call is made and the bubble is never a fake "Listening…" state.
  CANCELLED: "cancelled",
};

export const LIVE_MAX_TEXT = 4000; // bounds transcript size
// Provisional (unstable) preview is a SHORT hypothesis for the uncommitted tail:
// bounded so a single provider call can never be dominated by a growing draft.
export const PREVIEW_MAX_TEXT = 400;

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

// A SOFT-DELETED message is terminal for the live pipeline: every mutation below
// refuses it, so a late/queued translation, a segment commit, a cancellation or a
// transcript correction can never repopulate the text a deletion cleared. Purely
// additive - documents without the flag (everything predating a delete) match
// exactly as they did before. The `startSession` upsert is deliberately exempt: it
// only uses `$setOnInsert` and must still create the row for a new session.
const NOT_DELETED = { isDeleted: { $ne: true } };

// Defensive read of the `transcript` subdocument. A live message ALWAYS owns one
// (startSession creates it, and every later write uses dot-notation `$set`, which creates a
// missing parent), so a record WITHOUT a usable transcript was produced by something else
// (legacy data, a partial restore, a manual edit). Reading through it would throw a
// TypeError in the middle of a live request, so callers read via this helper and answer with
// the CONTROLLED `invalid_state` outcome instead of crashing.
const readTranscript = (doc) => {
  const transcript = doc ? doc.transcript : null;
  return transcript && typeof transcript === "object" ? transcript : null;
};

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
  // Progressive per-sentence segments (ordered). Merge is version-aware on the
  // client; only the server writes them.
  segments: Array.isArray(doc.segments) ? doc.segments : [],
  // PROVISIONAL live preview: ONE replaceable slot (never an array), so successive
  // unstable hypotheses replace the provisional portion instead of appending.
  preview: doc.preview || null,
  cancelledReason: doc.cancelledReason || null,
  serverVersion: Number(doc.serverVersion) || 0,
  createdAt: doc.createdAt,
  updatedAt: doc.updatedAt,
});

export const createLiveService = ({
  getDB,
  translateText,
  streamTranslate = null,
  getIO,
  now = () => new Date(),
}) => {
  const messages = async () => (await getDB()).collection("messages");

  const emit = (doc) => {
    const io = getIO && getIO();
    if (!io) return;
    io.to([`user:${doc.receiverId}`, `user:${doc.senderId}`]).emit(
      "liveMessage",
      publicLiveMessage(doc)
    );
  };

  // EPHEMERAL progressive translation output. Deliberately NOT persisted per delta:
  // only the completed translation is checkpointed (one bounded DB write). The identity
  // (attemptId, revision, seq) lets the receiver reject superseded/out-of-order output.
  const publishTranslationDelta = ({ receiverId, senderId, messageId, sessionId, revision, attemptId, seq, text, done }) => {
    const io = getIO && getIO();
    if (!io) return false;
    io.to([`user:${receiverId}`, `user:${senderId}`]).emit("liveTranslationDelta", {
      messageId: messageId ? String(messageId) : "",
      sessionId,
      revision,
      attemptId,
      seq,
      text,
      done: Boolean(done),
    });
    return true;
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

  // ---- DURABLE TRANSLATION TARGET (recipient's CURRENT preference) ----------------------
  // The FINAL translation targets the RECIPIENT's CURRENT preferred language, read from the
  // database at finalization time: a profile-language change made while the sender was still
  // speaking must not deliver the finished message in the language the recipient has just
  // moved away from. The session snapshot stays the fallback (and remains the source of the
  // in-flight live/preview/segment translations), so a missing user record, a malformed id or
  // a database error can never block the handoff.
  async function resolveTargetLanguage({ receiverId, snapshotLanguage = "", senderLanguage = "" }) {
    let targetLanguage = String(snapshotLanguage || "").trim();
    let resolvedFrom = targetLanguage ? "session_snapshot" : "none";
    if (receiverId && ObjectId.isValid(String(receiverId))) {
      try {
        const receiver = await (await getDB())
          .collection("users")
          .findOne({ _id: new ObjectId(String(receiverId)) }, { projection: { language: 1 } });
        const current =
          receiver && typeof receiver.language === "string" ? receiver.language.trim() : "";
        if (current) {
          resolvedFrom = current === targetLanguage ? "session_snapshot" : "profile";
          targetLanguage = current;
        }
      } catch {
        // Read failure or an unreadable user: keep the snapshot (never block finalization).
      }
    }
    return {
      targetLanguage,
      sourceLanguage: String(senderLanguage || "").trim(),
      resolvedFrom,
    };
  }

  // Resolve the durable target for an EXISTING session (one projection read + one user read),
  // so the value persisted in the atomic transition and the value sent to the provider are the
  // same by construction - including for a queued worker replaying the same document.
  async function resolveDurableTarget(col, { sessionId, senderId }) {
    const head = await col.findOne(
      { sessionId, senderId },
      { projection: { receiverId: 1, "transcript.senderLanguage": 1, "transcript.receiverLanguage": 1 } }
    );
    return resolveTargetLanguage({
      receiverId: head && head.receiverId,
      snapshotLanguage: head && head.transcript ? head.transcript.receiverLanguage : "",
      senderLanguage: head && head.transcript ? head.transcript.senderLanguage : "",
    });
  }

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
          // Progressive per-sentence translation state.
          segments: [],
          // Provisional live-preview slot (single, replaceable).
          preview: null,
          serverVersion: 0,
          createdAt: ts,
          updatedAt: ts,
        },
      },
      { upsert: true, returnDocument: "after" }
    );
    emit(doc);
    return doc;
  }

  // EVENT-DRIVEN CUMULATIVE SNAPSHOT (the ONE P2P live translation pipeline).
  //
  // The client submits a CHANGED cumulative transcript immediately (no interval, no
  // debounce, no sentence gate). `originalText` is CONFIRMED recognition only; an
  // unstable hypothesis travels separately as `provisionalText` so it can never be
  // mistaken for confirmed speech. The cumulative text is then translated through the
  // shared coalescer (`forState:"live"`, newest revision wins, one active request per
  // session) — the same scheduling path used by finalization, so overlapping content is
  // never translated independently by two pipelines.
  async function applySnapshot({ senderId, sessionId, revision, originalText, provisionalText = "" }) {
    const col = await messages();
    const ts = now();
    const hypothesis = String(provisionalText || "").trim();
    const set = {
      "transcript.originalText": originalText,
      "transcript.revision": revision,
      "transcript.provisionalText": hypothesis,
      transcriptRevision: revision,
      updatedAt: ts,
    };

    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: LIVE_STATE.LIVE,
        transcriptRevision: { $lt: revision },
        ...NOT_DELETED,
      },
      { $set: set },
      { returnDocument: "after" }
    );

    if (updated) {
      emit(updated);
      // Translate the newest cumulative transcript (confirmed + current hypothesis).
      // Latest-only coalescing is correct HERE because the content is cumulative: the
      // newest revision strictly contains everything earlier, so no words are lost.
      const combinedText = [originalText, hypothesis].filter(Boolean).join(" ").trim();
      scheduleTranslation(sessionId, {
        revision,
        text: combinedText,
        forState: "live",
        provisional: Boolean(hypothesis),
        messageId: updated._id,
        senderId: updated.senderId,
        receiverId: updated.receiverId,
        senderLanguage: updated.transcript && updated.transcript.senderLanguage,
        receiverLanguage: updated.transcript && updated.transcript.receiverLanguage,
      });
      return { outcome: "accepted", doc: updated };
    }

    // Classify without writing (the atomic guard above is the source of truth).
    const doc = await col.findOne({ sessionId });
    if (!doc) return { outcome: "not_found" };
    // A deleted message is GONE as far as this pipeline is concerned: reporting it
    // as such keeps the caller from classifying it as a stale/conflicting session.
    if (doc.isDeleted === true) return { outcome: "not_found" };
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

  // ---- PROGRESSIVE per-sentence translation ----
  //
  // Each committed sentence/segment is translated ON ITS OWN (with bounded prior
  // context), so sentence 1 can reach the receiver while the sender is still
  // speaking sentence 2. Segments are addressed by index, claimed idempotently by
  // `revision`, and committed behind a guard that can never overwrite a finalized
  // session or a newer attempt.
  // PROVISIONAL LIVE PREVIEW: a bounded, replaceable translation of the UNCOMMITTED
  // tail, so the receiver sees text WHILE the sender is still speaking — even on
  // engines that delay `isFinal`. It is never presented as confirmed recognition:
  // it lives in its own slot (`preview`), is labelled as changeable, and a FINAL or
  // a committed segment always supersedes it.
  //
  // One active preview per session with only the newest pending hypothesis is
  // enforced by (a) this monotonic `provisionalRevision` guard and (b) the shared
  // server-side coalescer, which keeps only the newest queued preview.
  async function applyPreview({ senderId, sessionId, revision, provisionalText, context }) {
    const col = await messages();
    const clean = String(provisionalText || "").trim().slice(0, PREVIEW_MAX_TEXT);
    if (!clean) return { outcome: "empty" };
    const rev = Number(revision);
    if (!Number.isInteger(rev) || rev < 1) return { outcome: "bad_revision" };

    const ts = now();
    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: LIVE_STATE.LIVE,
        ...NOT_DELETED,
        // ATOMIC obsolescence guard: only a STRICTLY NEWER hypothesis may replace the
        // stored one, so an out-of-order/obsolete result can never regress the preview.
        $or: [
          { "preview.provisionalRevision": { $exists: false } },
          { "preview.provisionalRevision": { $lt: rev } },
        ],
      },
      {
        $set: {
          "preview.sourceText": clean,
          "preview.provisionalRevision": rev,
          "preview.status": "pending",
          "preview.errorCode": null,
          updatedAt: ts,
        },
        $inc: { serverVersion: 1 },
      },
      { returnDocument: "after" }
    );

    if (!updated) {
      const doc = await col.findOne({ sessionId });
      if (!doc) return { outcome: "not_found" };
      if (String(doc.senderId) !== String(senderId)) return { outcome: "forbidden" };
      if (doc.liveState !== LIVE_STATE.LIVE) return { outcome: "not_live", state: doc.liveState, doc };
      return { outcome: "stale", doc };
    }
    emit(updated);

    // ONE coordinated scheduling path: provisional translation goes through the same
    // coalescer as segments and finalization (never a second provider pipeline).
    scheduleTranslation(sessionId, {
      forState: "preview",
      revision: rev,
      text: clean,
      context,
      senderId: updated.senderId,
      receiverId: updated.receiverId,
      senderLanguage: updated.transcript && updated.transcript.senderLanguage,
      receiverLanguage: updated.transcript && updated.transcript.receiverLanguage,
    });
    return { outcome: "accepted", doc: updated };
  }

  // Atomic commit of ONE translated segment. Never settles once the session left the
  // LIVE state (Final always wins) and never duplicates a (index, revision) delivery.
  // Committing a sentence also CLEARS the provisional preview, because the committed
  // text now covers the overlapping provisional tail (no duplicated words).
  async function commitSegment({ sessionId, index, revision, status, translatedText, errorCode }) {
    const col = await messages();
    const committed = await col.findOneAndUpdate(
      {
        sessionId,
        liveState: LIVE_STATE.LIVE,
        [`segments.${index}.revision`]: revision,
        [`segments.${index}.status`]: "pending",
        ...NOT_DELETED,
      },
      {
        $set: {
          [`segments.${index}.status`]: status,
          [`segments.${index}.translatedText`]: translatedText,
          [`segments.${index}.translatedRevision`]: revision,
          [`segments.${index}.errorCode`]: errorCode,
          [`segments.${index}.settledAt`]: now(),
          preview: null,
          updatedAt: now(),
        },
        $inc: { serverVersion: 1 },
      },
      { returnDocument: "after" }
    );
    if (committed) emit(committed);
    return committed;
  }

  async function applySegment({ senderId, sessionId, index, text, revision, context }) {
    const col = await messages();
    const clean = String(text || "").trim().slice(0, LIVE_MAX_TEXT);
    if (!clean) return { outcome: "empty" };
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i > 999) return { outcome: "bad_index" };

    const ts = now();
    const claimed = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: LIVE_STATE.LIVE,
        [`segments.${i}.revision`]: { $ne: revision },
        ...NOT_DELETED,
      },
      {
        $set: {
          [`segments.${i}.index`]: i,
          [`segments.${i}.originalText`]: clean,
          [`segments.${i}.revision`]: revision,
          [`segments.${i}.status`]: "pending",
          [`segments.${i}.errorCode`]: null,
          updatedAt: ts,
        },
        $inc: { serverVersion: 1 },
      },
      { returnDocument: "after" }
    );

    if (!claimed) {
      const doc = await col.findOne({ sessionId });
      if (!doc) return { outcome: "not_found" };
      if (String(doc.senderId) !== String(senderId)) return { outcome: "forbidden" };
      if (doc.liveState !== LIVE_STATE.LIVE) {
        return { outcome: "not_live", state: doc.liveState, doc };
      }
      // Same index + same revision already claimed => duplicate delivery, no-op.
      return { outcome: "idempotent", doc };
    }
    emit(claimed);

    // Translate ONLY this segment through the CONFIGURED execution path. In queue
    // mode we must NOT call the provider directly (that would bypass the shared
    // global provider limits): we enqueue a durable intent and leave the segment
    // pending for the worker.
    if (queueConfig().enabled) {
      void enqueueLiveIntent(sessionId, {
        revision,
        text: clean,
        forState: "live",
        claim: null,
      });
      return { outcome: "queued", doc: claimed };
    }

    // DIRECT mode: route the segment through the SHARED coalescer, so provisional
    // previews, committed segments and the FINAL translation are never independent
    // provider pipelines (one active translation per session). Each segment carries
    // its own deferred result, so a segment can never be coalesced away.
    let resolveOutcome = null;
    const settled = new Promise((resolve) => {
      resolveOutcome = resolve;
    });
    scheduleTranslation(sessionId, {
      forState: "segment",
      revision,
      index: i,
      text: clean,
      context,
      senderLanguage: claimed.transcript && claimed.transcript.senderLanguage,
      receiverLanguage: claimed.transcript && claimed.transcript.receiverLanguage,
      resolve: resolveOutcome,
    });
    const res = await settled;
    return res || { outcome: "superseded", doc: claimed };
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
    provisional = false,
    streamed = false,
  }) {
    const col = await messages();
    const ts = now();
    // Ownership is part of the ATOMIC commit filter, so a superseded worker's
    // result can never be written once a newer worker has claimed execution.
    const ownerFilter = owner ? { "translation.executionOwner": owner } : {};
    if (forState === "preview") {
      // Provisional result: committed ONLY while still live AND only if it still
      // answers the NEWEST hypothesis — an obsolete/slow preview is dropped atomically
      // rather than overwriting a newer one. It NEVER touches `translation.*`, so a
      // provisional result can never masquerade as a confirmed translation.
      const done = status === "done";
      const set = {
        "preview.translatedRevision": revision,
        "preview.status": done ? "done" : "failed",
        "preview.at": ts,
        updatedAt: ts,
      };
      if (done) set["preview.translatedText"] = translatedText;
      else set["preview.errorCode"] = errorCode || "unknown";
      const previewed = await col.findOneAndUpdate(
        {
          sessionId,
          liveState: LIVE_STATE.LIVE,
          "preview.provisionalRevision": revision,
          ...NOT_DELETED,
        },
        { $set: set, $inc: { serverVersion: 1 } },
        { returnDocument: "after" }
      );
      if (previewed) emit(previewed);
      return previewed;
    }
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
        {
          sessionId,
          liveState: LIVE_STATE.FINALIZING,
          "translation.claim": claim,
          ...NOT_DELETED,
          ...ownerFilter,
        },
        { $set: set, $inc: { serverVersion: 1 } },
        { returnDocument: "after" }
      );
    } else {
      const set = {
        "translation.forState": "live",
        "translation.provisional": provisional,
        // Diagnostics only: whether the published output was true token streaming.
        "translation.streamed": Boolean(streamed),
        updatedAt: ts,
      };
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
        {
          sessionId,
          liveState: LIVE_STATE.LIVE,
          "translation.revision": { $lt: revision },
          ...NOT_DELETED,
          ...ownerFilter,
        },
        { $set: set, $inc: { serverVersion: 1 } },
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

  async function finalizeSession({
    senderId,
    sessionId,
    revision,
    originalText,
    provisionalText = "",
    awaitFinal = false,
  }) {
    const col = await messages();
    const ts = now();
    const claim = claimId();
    // What the CLIENT sent as the unstable hypothesis. It is the only copy that may still
    // need PERSISTING (see the interim-only branch below).
    const incomingHypothesis = String(provisionalText || "").trim();
    // Hypothesis recovered from the record itself (see the fallback layer below).
    let storedHypothesis = "";

    // An EMPTY finalize request must NEVER overwrite speech that was already accepted on
    // the server (the gateway submits every revision itself, so the client may legitimately
    // send an empty body). Fall back to the STORED transcript before deciding "empty".
    if (!String(originalText || "").trim()) {
      const stored = await col.findOne({ sessionId, senderId });
      const storedTranscript = readTranscript(stored);
      if (storedTranscript) {
        originalText = String(storedTranscript.originalText || "").trim();
        if (!incomingHypothesis) {
          // FALLBACK INTERIM LAYER: recover the hypothesis already on the record (an empty
          // body, a queued replay, or a client that lost its last snapshot) so partial
          // speech is never reclassified as terminal "no speech".
          storedHypothesis = String(storedTranscript.provisionalText || "").trim();
          // Keep the call's interim-text layer in sync with what is actually there.
          provisionalText = storedHypothesis;
        }
      }
    }

    // The hypothesis THIS call must reason about, from EITHER source. It stays INTERIM data:
    // it is never treated as confirmed speech, but it is what lets an INTERIM-ONLY recording
    // be reported as `cancelled_interim_only` (unconfirmed, readable) instead of "no speech".
    const effectiveHypothesis = incomingHypothesis || storedHypothesis;

    // NO-SPEECH / EMPTY recording: never call the provider and never leave a bubble in a
    // fake live state. This is an explicit, terminal CANCELLED state — but INTERIM-ONLY
    // speech must NOT be reported as "no speech": the unstable hypothesis is preserved as
    // UNCONFIRMED while the already-translated live text stays readable.
    if (!String(originalText || "").trim()) {
      const scope = {
        sessionId,
        senderId,
        liveState: { $in: [LIVE_STATE.LIVE, LIVE_STATE.FINALIZING] },
        // A deleted message is never cancelled/finalized again (see NOT_DELETED).
        ...NOT_DELETED,
      };
      // Persist an explicitly supplied hypothesis first, so a lost last snapshot can
      // never turn real speech into "no speech".
      if (incomingHypothesis) {
        await col.findOneAndUpdate(
          scope,
          { $set: { "transcript.provisionalText": incomingHypothesis, updatedAt: ts } },
          { returnDocument: "after" }
        );
      }
      // A hypothesis may live in the CURRENT field or in the legacy preview slot. When this
      // call already KNOWS one exists (the client sent it, or it was recovered from the
      // record above), that knowledge is used directly instead of re-deriving it from the
      // document shape - so a stored hypothesis can never be downgraded to terminal "no speech".
      const HYPOTHESIS_PRESENT = effectiveHypothesis
        ? {}
        : {
            $or: [
              { "transcript.provisionalText": { $exists: true, $ne: "" } },
              { "preview.sourceText": { $exists: true, $ne: "" } },
            ],
          };
      const provisional = await col.findOneAndUpdate(
        { ...scope, ...HYPOTHESIS_PRESENT },
        {
          $set: {
            liveState: LIVE_STATE.CANCELLED,
            cancelledReason: "interim_only",
            // Keep the readable live translation: it IS the translation of what was said.
            "translation.unconfirmed": true,
            "preview.status": "unconfirmed",
            updatedAt: ts,
          },
          $inc: { serverVersion: 1 },
        },
        { returnDocument: "after" }
      );
      const cancelled =
        provisional ||
        (await col.findOneAndUpdate(
          scope,
          {
            $set: {
              liveState: LIVE_STATE.CANCELLED,
              cancelledReason: "no_speech",
              "translation.status": "idle",
              "translation.translatedText": null,
              "transcript.provisionalText": "",
              preview: null,
              updatedAt: ts,
            },
            $inc: { serverVersion: 1 },
          },
          { returnDocument: "after" }
        ));
      if (cancelled) {
        emit(cancelled);
        return { outcome: provisional ? "cancelled_interim_only" : "cancelled", doc: cancelled };
      }
      const existing = await col.findOne({ sessionId });
      if (!existing) return { outcome: "not_found" };
      if (String(existing.senderId) !== String(senderId)) return { outcome: "forbidden" };
      return { outcome: "terminal", doc: existing };
    }

    // Resolve the recipient's CURRENT preferred language BEFORE the atomic transition, so the
    // persisted target and the provider request cannot disagree (and a queued replay of this
    // document reuses exactly the same target).
    const languageTarget = await resolveDurableTarget(col, { sessionId, senderId });

    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: LIVE_STATE.LIVE,
        transcriptRevision: { $lte: revision },
        ...NOT_DELETED,
      },
      {
        $set: {
          liveState: LIVE_STATE.FINALIZING,
          "transcript.originalText": originalText,
          "transcript.revision": revision,
          transcriptRevision: revision,
          // The confirmed transcript is now authoritative: a leftover hypothesis is
          // cleared so it can never be shown next to the Final translation.
          "transcript.provisionalText": "",
          "translation.claim": claim,
          "translation.forState": "live",
          "translation.status": "pending",
          // The DURABLE target of this message (recipient's preference at finalization time).
          "translation.targetLanguage": languageTarget.targetLanguage || null,
          "translation.sourceLanguage": languageTarget.sourceLanguage || null,
          "translation.targetResolvedFrom": languageTarget.resolvedFrom,
          // The authoritative FINAL translation supersedes the provisional preview:
          // the provisional slot is cleared as part of the SAME atomic transition, so
          // the receiver can never show stale provisional text next to the final.
          preview: null,
          ...queueMarker("VOICE_FINAL", { sessionId, revision, claim, forState: "final" }),
          updatedAt: ts,
        },
        $inc: { serverVersion: 1 },
      },
      { returnDocument: "after" }
    );

    if (updated) {
      emit(updated);
      // Never a TypeError from a nested read: a record without a usable transcript cannot be
      // translated at all, so answer with the CONTROLLED `invalid_state` outcome. The document
      // stays FINALIZING/pending, and the stale-session recovery turns it into a RETRYABLE
      // failure (recoverStale -> FAILED), so it cannot be left stuck.
      const transcript = readTranscript(updated);
      if (!transcript || !String(transcript.originalText || "").trim()) {
        return { outcome: "invalid_state", doc: updated };
      }
      const runPromise = scheduleTranslation(
        sessionId,
        {
          revision,
          text: originalText,
          forState: "final",
          claim,
          messageId: updated._id,
          senderId: updated.senderId,
          receiverId: updated.receiverId,
          // The durable session snapshot wins; the STORED transcript is the fallback and
          // "auto" is the explicit last resort. The provider layer resolves "auto" as
          // auto-detect (see azureTranslate AUTO_SOURCES), so an unknown source can never be
          // silently assumed to be English.
          senderLanguage: languageTarget.sourceLanguage || transcript.senderLanguage || "auto",
          receiverLanguage: languageTarget.targetLanguage || transcript.receiverLanguage || "",
        },
        { awaitRun: Boolean(awaitFinal) }
      );
      if (runPromise) {
        // Durability: finish the FINAL translation WITHIN the request so it is not
        // lost when a serverless function is frozen after responding. The outcome
        // is unchanged ("finalizing"); the client reconciles the terminal state.
        try {
          await runPromise;
        } catch {
          // leave non-terminal for recovery / retry
        }
        const latest = await col.findOne({ sessionId });
        return { outcome: "finalizing", doc: latest || updated };
      }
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
      // Re-resolve the recipient's CURRENT language: the message has not been delivered yet,
      // so this attempt must use the language the recipient reads right now.
      const retryTarget = await resolveDurableTarget(col, { sessionId, senderId });
      const retried = await col.findOneAndUpdate(
        { sessionId, senderId, liveState: LIVE_STATE.FAILED },
        {
          $set: {
            liveState: LIVE_STATE.FINALIZING,
            "translation.claim": claim2,
            "translation.forState": "live",
            "translation.status": "pending",
            "translation.targetLanguage": retryTarget.targetLanguage || null,
            "translation.sourceLanguage": retryTarget.sourceLanguage || null,
            "translation.targetResolvedFrom": retryTarget.resolvedFrom,
            ...queueMarker("VOICE_FINAL", { sessionId, revision, claim: claim2, forState: "final" }),
            updatedAt: ts,
          },
        },
        { returnDocument: "after" }
      );
      if (!retried) return { outcome: "idempotent_final", doc };
      emit(retried);
      // Same defensive read as the main path above: a record without a usable transcript
      // answers with the CONTROLLED `invalid_state` outcome instead of a TypeError (and no
      // provider request is scheduled with an unknown/empty text).
      const retriedTranscript = readTranscript(retried);
      if (!retriedTranscript || !String(retriedTranscript.originalText || "").trim()) {
        return { outcome: "invalid_state", doc: retried };
      }
      scheduleTranslation(sessionId, {
        revision,
        text: originalText,
        forState: "final",
        claim: claim2,
        senderLanguage: retryTarget.sourceLanguage || retriedTranscript.senderLanguage || "auto",
        receiverLanguage: retryTarget.targetLanguage || retriedTranscript.receiverLanguage || "",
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
      { $set: { liveState: LIVE_STATE.INTERRUPTED, preview: null, updatedAt: now() }, $inc: { serverVersion: 1 } },
      { returnDocument: "after" }
    );
    if (updated) emit(updated);
    return updated;
  }

  // Sender-only retry of a FAILED final translation on the SAME message.
  // `awaitFinal` mirrors finalizeSession: the retry completes WITHIN the request, so a
  // frozen serverless function cannot lose it (the client still reconciles the terminal
  // state through its bounded status poll).
  async function retryTranslation({ senderId, sessionId, awaitFinal = false }) {
    const col = await messages();
    const ts = now();
    const claim = claimId();
    // The message is still undelivered: target the recipient's CURRENT language.
    const languageTarget = await resolveDurableTarget(col, { sessionId, senderId });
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
          "translation.targetLanguage": languageTarget.targetLanguage || null,
          "translation.sourceLanguage": languageTarget.sourceLanguage || null,
          "translation.targetResolvedFrom": languageTarget.resolvedFrom,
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
      // Same defensive read as finalizeSession: the text that must be re-translated is read
      // through the helper, so a record without a usable transcript answers with the
      // CONTROLLED `invalid_state` outcome instead of a TypeError.
      const transcript = readTranscript(retried);
      if (!transcript || !String(transcript.originalText || "").trim()) {
        return { outcome: "invalid_state", doc: retried };
      }
      const runPromise = scheduleTranslation(
        sessionId,
        {
          revision: retried.transcriptRevision,
          text: transcript.originalText,
          forState: "final",
          claim,
          senderLanguage: languageTarget.sourceLanguage || transcript.senderLanguage || "auto",
          receiverLanguage: languageTarget.targetLanguage || transcript.receiverLanguage || "",
        },
        { awaitRun: Boolean(awaitFinal) }
      );
      if (runPromise) {
        // Durability: finish the retried FINAL translation within the request.
        try {
          await runPromise;
        } catch {
          // leave non-terminal for recovery / another retry
        }
        const latest = await col.findOne({ sessionId });
        return { outcome: "finalizing", doc: latest || retried };
      }
      return { outcome: "finalizing", doc: retried };
    }
    const doc = await col.findOne({ sessionId });
    if (!doc) return { outcome: "not_found" };
    // Same rule as the live pipeline: a deleted message cannot be corrected.
    if (doc.isDeleted === true) return { outcome: "not_found" };
    if (String(doc.senderId) !== String(senderId)) return { outcome: "forbidden" };
    if (doc.liveState === LIVE_STATE.FINAL) return { outcome: "idempotent_final", doc };
    if (doc.liveState === LIVE_STATE.FINALIZING) return { outcome: "in_progress", doc };
    const attempts = (doc.translation && doc.translation.attempt) || 0;
    if (attempts >= MAX_TRANSLATION_ATTEMPTS) return { outcome: "retry_exhausted", doc };
    return { outcome: "not_retryable", doc };
  }

  // Sender-only transcript correction on the SAME message (bumps the revision so
  // older translation results can never overwrite the corrected version).
  // `awaitFinal` mirrors finalizeSession/retryTranslation (durable on serverless).
  async function correctTranscript({ senderId, sessionId, revision, originalText, awaitFinal = false }) {
    const col = await messages();
    const ts = now();
    const claim = claimId();
    // A correction re-translates the message: resolve the recipient's CURRENT language.
    const languageTarget = await resolveDurableTarget(col, { sessionId, senderId });
    const updated = await col.findOneAndUpdate(
      {
        sessionId,
        senderId,
        liveState: { $in: [LIVE_STATE.FINAL, LIVE_STATE.FAILED, LIVE_STATE.INTERRUPTED] },
        transcriptRevision: { $lt: revision },
        ...NOT_DELETED,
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
          "translation.targetLanguage": languageTarget.targetLanguage || null,
          "translation.sourceLanguage": languageTarget.sourceLanguage || null,
          "translation.targetResolvedFrom": languageTarget.resolvedFrom,
          ...queueMarker("VOICE_FINAL", { sessionId, revision, claim, forState: "final" }),
          updatedAt: ts,
        },
      },
      { returnDocument: "after" }
    );
    if (updated) {
      emit(updated);
      // Same defensive read as finalizeSession/retryTranslation (see readTranscript): a
      // correction on a record without a usable transcript is answered with the CONTROLLED
      // `invalid_state` outcome instead of throwing a TypeError.
      const transcript = readTranscript(updated);
      if (!transcript || !String(transcript.originalText || "").trim()) {
        return { outcome: "invalid_state", doc: updated };
      }
      const runPromise = scheduleTranslation(
        sessionId,
        {
          revision,
          text: originalText,
          forState: "final",
          claim,
          senderLanguage: languageTarget.sourceLanguage || transcript.senderLanguage || "auto",
          receiverLanguage: languageTarget.targetLanguage || transcript.receiverLanguage || "",
        },
        { awaitRun: Boolean(awaitFinal) }
      );
      if (runPromise) {
        // Durability: finish the re-translation within the request (see finalizeSession).
        try {
          await runPromise;
        } catch {
          // leave non-terminal for recovery / retry
        }
        const latest = await col.findOne({ sessionId });
        return { outcome: "finalizing", doc: latest || updated };
      }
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
  // correctness of a live session). Marks long-idle "live" sessions interrupted, and
  // settles a long-stuck "finalizing" session as a SAFE, RETRYABLE failure.
  async function recoverStale({ maxIdleMs = 120000 } = {}) {
    const col = await messages();
    const ts = now();
    const cutoff = new Date(ts.getTime() - maxIdleMs);
    await col.updateMany(
      { kind: "live", liveState: LIVE_STATE.LIVE, updatedAt: { $lt: cutoff } },
      { $set: { liveState: LIVE_STATE.INTERRUPTED, updatedAt: ts } }
    );
    // A FINALIZING session whose worker/process died would otherwise stay "Finalizing…"
    // forever. NO partial or malformed text is written: the prior readable translation is
    // preserved, a safe error code is recorded, and the sender can Retry (FAILED is
    // retryable) or correct the transcript. A healthy finalize finishes in well under the
    // cutoff (provider timeout 60s + request bound), so this can never race a live attempt.
    await col.updateMany(
      { kind: "live", liveState: LIVE_STATE.FINALIZING, updatedAt: { $lt: cutoff } },
      {
        $set: {
          liveState: LIVE_STATE.FAILED,
          "translation.status": "failed",
          "translation.errorCode": "finalize_abandoned",
          "translation.abandonedAt": ts,
          updatedAt: ts,
        },
        $inc: { serverVersion: 1 },
      }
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
  // When `awaitRun` is set (and the queue is disabled), the caller may await the
  // drain so the FINAL translation COMPLETES within the request — important on
  // serverless hosts that freeze the process after the response is sent. This
  // also covers the case where a live translation is already in flight.
  // The slot for each kind of work is deliberately DIFFERENT, because the guarantees
  // differ:
  //   final   -> newest wins (the complete transcript is authoritative)
  //   segment -> FIFO, NEVER dropped (every committed sentence must be translated)
  //   preview -> newest wins (a provisional hypothesis is replaceable)
  //   live    -> newest wins (legacy cumulative snapshot task)
  // This is the ONE scheduling path for previews, segments and finalization.
  function scheduleTranslation(sessionId, task, { awaitRun = false } = {}) {
    if (queueConfig().enabled) {
      void enqueueLiveIntent(sessionId, task);
      return null;
    }
    let entry = inFlight.get(sessionId);
    if (!entry) {
      let resolveDone;
      const done = new Promise((resolve) => {
        resolveDone = resolve;
      });
      entry = {
        queued: null,
        final: null,
        preview: null,
        segments: [],
        done,
        // Participant identity for ephemeral delta publication (no DB read per task).
        receiverId: task.receiverId || "",
        senderId: task.senderId || "",
        messageId: task.messageId || "",
        activeStream: null,
      };
      inFlight.set(sessionId, entry);
      Promise.resolve(run(sessionId, entry, task)).finally(() => resolveDone());
      return awaitRun ? done : null;
    }
    if (task.receiverId) entry.receiverId = task.receiverId;
    if (task.senderId) entry.senderId = task.senderId;
    if (task.messageId) entry.messageId = task.messageId;
    if (task.forState === "final") {
      // A finalization supersedes the live stream: stop publishing partial output for a
      // revision that is about to be replaced by the authoritative reconciliation.
      if (entry.activeStream) {
        try {
          entry.activeStream.controller.abort();
        } catch {
          // ignore
        }
        entry.activeStream = null;
      }
      entry.final = task; // finalization has priority
    } else if (task.forState === "segment") entry.segments.push(task); // never coalesced away
    else if (task.forState === "preview") entry.preview = task; // newest preview only
    else entry.queued = task; // newest live snapshot wins (superseded by a newer one)
    return awaitRun ? entry.done : null;
  }

  // Priority: final > committed segments > provisional preview > legacy live.
  const nextTask = (entry) =>
    entry.final || entry.segments.shift() || entry.preview || entry.queued;

  const taskMode = (task) =>
    task.forState === "final" ? "final" : task.forState === "preview" ? "preview" : "live";

  async function run(sessionId, entry, firstTask) {
    let task = firstTask;
    while (task) {
      // The task we are about to run leaves its slot; the OTHER droppable slots are
      // cleared because a higher-priority task supersedes them by design.
      const next = nextTask(entry);
      entry.final = null;
      entry.queued = null;
      entry.preview = null;

      const t = startTrace("live.translate");
      t.mark("provider_start");
      // Sanitized correlation for THIS attempt: ids + stage + duration + safe code only.
      const correlationId = task.claim || claimId();
      const providerStartedAt = Date.now();
      const diag = (stage, extra = {}) =>
        logTranslationOutcome({
          correlationId,
          sessionId,
          revision: task.revision,
          forState: task.forState,
          stage,
          durationMs: Date.now() - providerStartedAt,
          ...extra,
        });
      diag("provider_start");
      const hasText = typeof task.text === "string" && task.text.trim().length > 0;
      let translatedText = "";
      let status = "done";
      let errorCode = null;
      let streamed = false;
      if (hasText) {
        // ONE active translation task per session (enforced by this coalescer) plus the
        // newest pending cumulative revision: a streaming attempt publishes partial
        // output IMMEDIATELY and checkpoints the completed text exactly once.
        const useStream = Boolean(streamTranslate) && task.forState !== "segment" && task.stream !== false;
        if (useStream) {
          const attemptId = claimId();
          const controller = new AbortController();
          entry.activeStream = { attemptId, controller };
          let seq = 0;
          try {
            translatedText = await streamTranslate(
              task.text,
              task.senderLanguage,
              task.receiverLanguage,
              {
                mode: taskMode(task),
                context: task.context,
                signal: controller.signal,
                onDelta: (delta, full) => {
                  // Superseded/finalized attempts must never publish further output.
                  if (entry.activeStream?.attemptId !== attemptId) return;
                  seq += 1;
                  publishTranslationDelta({
                    receiverId: entry.receiverId,
                    senderId: entry.senderId,
                    messageId: entry.messageId,
                    sessionId,
                    revision: task.revision,
                    attemptId,
                    seq,
                    text: full,
                    done: false,
                  });
                },
              }
            );
            streamed = true;
            t.mark("stream_done");
          } catch (e) {
            const code = (e && e.code) || "provider_error";
            if (code === "provider_stream_unsupported") {
              // Verified limitation: fall back ONLINE to one completed response. This is
              // NOT token streaming and is reported as such.
              t.mark("stream_unsupported");
              try {
                translatedText = await translateText(task.text, task.senderLanguage, task.receiverLanguage, {
                  mode: taskMode(task),
                  context: task.context,
                });
                streamed = false;
              } catch (fallbackError) {
                status = "failed";
                errorCode = (fallbackError && fallbackError.code) || "provider_error";
              }
            } else if (code === "translate_superseded") {
              // Superseded by a newer revision/finalization: no commit, no failure.
              status = "superseded";
              errorCode = code;
            } else {
              status = "failed";
              errorCode = code;
            }
          } finally {
            if (entry.activeStream?.attemptId === attemptId) entry.activeStream = null;
          }
        } else {
          try {
            translatedText = await translateText(
              task.text,
              task.senderLanguage,
              task.receiverLanguage,
              // A segment keeps the segment-aware prompt via its bounded context.
              { mode: taskMode(task), context: task.context }
            );
          } catch (e) {
            status = "failed";
            errorCode = (e && e.code) || "provider_error";
          }
        }
      }
      t.mark("provider_done");
      // The EXACT safe failure category is now recorded for every attempt (never content).
      diag(status === "done" ? "provider_done" : status === "superseded" ? "provider_superseded" : "provider_failed", {
        code: errorCode,
        attemptId: entry.activeStream?.attemptId || null,
        streamed,
      });
      // A superseded stream is never committed (it would overwrite newer output).
      if (status === "superseded") {
        t.mark("superseded");
        t.end();
        task = next;
        continue;
      }
      if (hasText && translatedText) {
        publishTranslationDelta({
          receiverId: entry.receiverId,
          senderId: entry.senderId,
          messageId: entry.messageId,
          sessionId,
          revision: task.revision,
          attemptId: entry.activeStream?.attemptId || null,
          seq: 0,
          text: translatedText,
          done: true,
        });
      }
      task.streamed = streamed;
      let persistedDoc = null;
      try {
        if (task.forState === "segment") {
          const committed = await commitSegment({
            sessionId,
            index: task.index,
            revision: task.revision,
            status,
            translatedText: status === "done" ? translatedText : null,
            errorCode,
          });
          persistedDoc = committed;
          if (typeof task.resolve === "function") {
            task.resolve({ outcome: committed ? status : "superseded", doc: committed });
          }
        } else {
          persistedDoc = await applyTranslation({
            sessionId,
            revision: task.revision,
            forState: task.forState,
            translatedText: status === "done" ? translatedText : null,
            status,
            claim: task.claim,
            errorCode,
            // A live translation of a transcript that still contains an unstable
            // hypothesis is marked provisional, so the receiver can label it
            // "Live — may change." while it waits for confirmed recognition.
            provisional: Boolean(task.provisional),
            streamed: Boolean(task.streamed),
          });
        }
      } catch {
        // Persistence failure: leave the document non-terminal for recovery/retry.
        if (typeof task.resolve === "function") task.resolve({ outcome: "superseded" });
      }
      diag("persisted", {
        code: errorCode,
        streamed,
        attemptId: entry.activeStream?.attemptId || null,
        persisted: Boolean(persistedDoc),
      });
      t.mark("persist");
      t.end();
      task = next;
    }
    // Close the "work queued during the final iteration" race: if something
    // arrived while we were finishing, keep the entry and drain it.
    const latest = inFlight.get(sessionId);
    const late = latest ? nextTask(latest) : null;
    if (late) {
      latest.final = null;
      latest.queued = null;
      latest.preview = null;
      await run(sessionId, latest, late);
      return;
    }
    if (latest === entry) inFlight.delete(sessionId);
  }

  return {
    startSession,
    applySnapshot,
    applySegment,
    applyPreview,
    publishTranslationDelta,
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
