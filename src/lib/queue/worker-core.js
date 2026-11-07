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
    source = tr.senderLanguage;
    target = tr.receiverLanguage;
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
