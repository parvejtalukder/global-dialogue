// Worker core: processes ONE durable intent. Pure logic with injected deps so it
// can be tested offline. Repeats are safe: results are written with atomic,
// guarded updates and settled intents are skipped.
import { INTENT, JOB_KIND } from "./intents.js";

// Local deferrals (our own rate limit / a busy session lease) are NOT provider
// failures: they must NOT settle the message or consume provider retry attempts.
export const DEFERRAL_CODES = new Set([
  "defer_local",
  "session_busy",
  "global_busy",
]);
export const isDeferral = (error) =>
  Boolean(error && (error.isDeferral || DEFERRAL_CODES.has(error.code)));

// Transient errors may be retried by BullMQ; invalid/terminal ones are not.
export const isTransientError = (error) => {
  if (isDeferral(error)) return false; // handled separately, never settles
  const code = error && error.code;
  if (!code) return true; // unknown -> allow a bounded retry
  if (code === "provider_rate_limit" || code === "provider_timeout") return true;
  if (code === "provider_http") {
    const status = error.status || 0;
    return status === 0 || status >= 500;
  }
  return false; // truncated/empty/malformed/missing-target are terminal
};

export async function processIntent({ intentId, deps }) {
  const {
    loadIntent,
    loadMessage,
    translateText,
    applyText,
    applyLive,
    markDone,
    markFailed,
    markSuperseded,
    checkFence,
    now = () => new Date(),
  } = deps;

  const intent = await loadIntent(intentId);
  if (!intent) return { outcome: "missing" };
  if (intent.status === INTENT.SUPERSEDED) return { outcome: "superseded" };
  if (intent.status === INTENT.DONE || intent.status === INTENT.FAILED) {
    return { outcome: "already_settled" };
  }

  const isText =
    intent.kind === JOB_KIND.TEXT ||
    (intent.kind === JOB_KIND.RETRY && intent.forState === "text");

  const message = await loadMessage(intent);
  if (!message) return { outcome: "message_missing" };

  let text;
  let source;
  let target;
  let mode;
  let apply;

  if (isText) {
    const tm = message.textMessage;
    if (!tm || tm.translationStatus !== "pending") return { outcome: "not_pending" };
    text = tm.originalText;
    source = tm.senderLanguage;
    target = tm.receiverLanguage;
    mode = "final";
    apply = (translatedText, status, errorCode) =>
      applyText({ intent, translatedText, status, errorCode });
  } else {
    // Voice: only a still-active session whose claim still matches may proceed.
    if (message.liveState !== "live" && message.liveState !== "finalizing") {
      await markSuperseded(intent._id, now());
      return { outcome: "not_active", state: message.liveState };
    }
    // A live intent OLDER than the current transcript revision is superseded.
    if (
      intent.forState === "live" &&
      (message.transcriptRevision ?? 0) > (intent.revision ?? 0)
    ) {
      await markSuperseded(intent._id, now());
      return { outcome: "superseded_revision" };
    }
    if (intent.claim && message.translation && message.translation.claim !== intent.claim) {
      await markSuperseded(intent._id, now());
      return { outcome: "superseded_claim" };
    }
    // Optional distributed fence: reject a result whose lease was superseded.
    if (typeof checkFence === "function" && !(await checkFence(intent))) {
      await markSuperseded(intent._id, now());
      return { outcome: "superseded_fence" };
    }
    const tr = message.transcript || {};
    text = tr.originalText;
    // The DURABLE translation target resolved when the session was finalized (the recipient's
    // preferred language at that moment). Sessions created before the target was persisted fall
    // back to the session snapshot, so a replay is never left without a target.
    source = (message.translation && message.translation.sourceLanguage) || tr.senderLanguage;
    target = (message.translation && message.translation.targetLanguage) || tr.receiverLanguage;
    mode = intent.forState === "final" ? "final" : "live";
    apply = (translatedText, status, errorCode) =>
      applyLive({ intent, translatedText, status, errorCode });
  }

  const hasText = typeof text === "string" && text.trim().length > 0;
  if (!hasText) {
    // Empty recording: settle as done without a provider call.
    await apply("", "done", null);
    await markDone(intent._id, now());
    return { outcome: "empty" };
  }

  let translatedText = "";
  try {
    translatedText = await translateText(text, source, target, { mode });
  } catch (error) {
    // Deferral: never settle, never consume attempts -> let the worker re-defer.
    if (isDeferral(error)) throw error;
    const code = (error && error.code) || "provider_error";
    if (isTransientError(error)) {
      // Keep the intent for BullMQ's bounded retry; do not settle as failed.
      throw error;
    }
    // Preserve the prior readable translation (guarded update keeps it).
    await apply(null, "failed", code);
    await markFailed(intent._id, code, now());
    return { outcome: "failed", code };
  }

  const applied = await apply(translatedText, "done", null);
  await markDone(intent._id, now());
  return { outcome: "done", applied: Boolean(applied) };
}

// Processes ONE durable GROUP_TURN intent (voice→text translation for a group
// turn). Revalidates authoritative turn state BEFORE processing; commits are
// guarded atomically (see the worker's applyGroupTranslation).
export async function processGroupIntent({ intentId, deps }) {
  const {
    loadIntent,
    loadGroupTurn,
    claimGroupTranslation,
    translateText,
    applyGroupTranslation,
    markDone,
    markFailed,
    markSuperseded,
    now = () => new Date(),
  } = deps;

  const intent = await loadIntent(intentId);
  if (!intent) return { outcome: "missing" };
  if (intent.status === INTENT.SUPERSEDED) return { outcome: "superseded" };
  if (intent.status === INTENT.DONE || intent.status === INTENT.FAILED) {
    return { outcome: "already_settled" };
  }

  const turn = await loadGroupTurn(intent);
  if (!turn) {
    await markFailed(intent._id, "turn_missing", now());
    return { outcome: "turn_missing" };
  }

  const lang = String(intent.language || "").trim().toLowerCase();
  const source = String(turn.speakerLanguage || "").trim().toLowerCase();
  if (!lang || !source || lang === source) {
    await markDone(intent._id, now());
    return { outcome: "noop_language" };
  }

  const text = turn.transcript?.originalText || "";
  if (!text.trim()) {
    await markDone(intent._id, now());
    return { outcome: "empty" };
  }

  const mode = intent.mode === "final" ? "final" : "live";
  const acceptedRevision = turn.transcript?.transcriptRevision ?? 0;

  if (mode === "live") {
    // Fresh content is only accepted while the turn is still recording...
    if (turn.state !== "recording") {
      await markSuperseded(intent._id, now());
      return { outcome: "superseded_not_recording" };
    }
    // ...and only for the current (or newer) accepted revision.
    if ((intent.revision ?? 0) < acceptedRevision) {
      await markSuperseded(intent._id, now());
      return { outcome: "superseded_stale" };
    }
  }
  // FINAL content is allowed even after the turn has ENDED — only already
  // accepted content is translated; no fresh content is inferred.

  const claimed = await claimGroupTranslation({ intent });
  if (!claimed) {
    // Another worker already owns (or finished) this language/revision/mode.
    await markDone(intent._id, now());
    return { outcome: "deduped" };
  }

  let out = "";
  try {
    out = await translateText(text, source, lang, { mode });
  } catch (error) {
    if (isDeferral(error)) throw error; // never settle a local deferral
    const code = (error && error.code) || "translate_error";
    if (isTransientError(error)) throw error; // bounded provider retry
    await applyGroupTranslation({ intent, translatedText: null, status: "failed", errorCode: code });
    await markFailed(intent._id, code, now());
    return { outcome: "failed", code };
  }

  await applyGroupTranslation({ intent, translatedText: out, status: "done", errorCode: null });
  await markDone(intent._id, now());
  return { outcome: "done" };
}

