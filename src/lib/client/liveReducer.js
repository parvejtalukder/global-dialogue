// Pure client-side reducer for live voice bubbles (no React/DOM). Testable offline.
export const isTerminal = (s) => s === "final" || s === "failed" || s === "interrupted";

// Ordered per-sentence segments that already have a translation.
export const progressiveSegments = (msg) =>
  Array.isArray(msg && msg.segments) ? msg.segments.filter((s) => s && s.translatedText) : [];

// Merge ordered segments WITHOUT regression. A segment is addressed by
// (index, revision) and may only advance; genuinely repeated sentences are
// preserved because they are DISTINCT indices. Segments never replace the
// reconciled FINAL translation (that is chosen first by readableTranslation).
export const mergeSegments = (cur = [], incoming = []) => {
  const byIndex = new Map();
  const score = (v) => (v && v.translatedText ? 2 : 0) + (v && v.status === "done" ? 1 : 0);
  for (const seg of [...(Array.isArray(cur) ? cur : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!seg || typeof seg.index !== "number") continue;
    const prev = byIndex.get(seg.index);
    const rev = seg.revision || 0;
    const prevRev = (prev && prev.revision) || 0;
    if (!prev || rev > prevRev || (rev === prevRev && score(seg) >= score(prev))) {
      byIndex.set(seg.index, seg);
    }
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
};

// Which of two candidate translations is authoritative. Same revision with an equal text
// score is decided by how TERMINAL the status is, so a Failed translation can never be
// masked by a Pending one (and a retry's pending state never resurrects a cleared error).
const TERMINALITY = (t) => (t.status === "done" ? 2 : t.status === "failed" ? 1 : 0);

export const pickTranslation = (a = {}, b = {}) => {
  const ra = a.revision || 0;
  const rb = b.revision || 0;
  if (rb > ra) return b;
  if (ra > rb) return a;
  const score = (t) => (t.translatedText ? 2 : 0) + (t.status === "done" ? 1 : 0);
  if (score(b) > score(a)) return b;
  if (score(a) > score(b)) return a;
  return TERMINALITY(b) > TERMINALITY(a) ? b : a;
};

// ---- PROVISIONAL LIVE PREVIEW ------------------------------------------------
// The preview is ONE replaceable slot (never an array): successive unstable
// hypotheses replace the provisional portion of the SAME bubble, so a draft is
// never appended as a new sentence/message. It is only ever DISPLAYED as
// provisional — `previewText` is deliberately kept separate from
// `readableTranslation` (the confirmed/committed translation).
export const previewText = (msg) => {
  const p = msg && msg.preview;
  if (!p) return "";
  // `unconfirmed`: only unstable interim speech existed at stop — preserved, never
  // presented as confirmed recognition.
  return p.status === "done" || p.status === "unconfirmed" ? p.translatedText || "" : "";
};

export const isPreviewUnconfirmed = (msg) =>
  Boolean(msg && msg.preview && msg.preview.status === "unconfirmed");

// Newest hypothesis wins; a stale provisional result can never regress the text.
export const pickPreview = (a, b) => {
  const score = (p) =>
    !p ? -1 : (Number(p.provisionalRevision) || 0) * 100000 + (Number(p.translatedRevision) || 0);
  return score(b) >= score(a) ? b : a;
};

// Terminal states supersede the provisional preview (an `unconfirmed` preview is
// preserved ONLY by the server's interim-only cancellation, which sets the status).
const PREVIEW_KILLING_STATES = new Set(["final", "interrupted", "failed"]);
const settlePreview = (msg) => {
  if (msg && PREVIEW_KILLING_STATES.has(msg.liveState)) msg.preview = null;
  return msg;
};

// Merge a newer payload into an existing live bubble WITHOUT regression.
//
// Selection is AUTHORITATIVE, not heuristic: the server's monotonic
// `serverVersion` decides when both sides have one (a higher version always wins,
// regardless of the local status weight or array order). Fallbacks for records
// that predate serverVersion:
//   - FINAL is terminal (only a higher serverVersion may replace it),
//   - transcript revision decides,
//   - then a bounded state weight that recognises Finalizing -> Failed and genuine
//     retry transitions (Failed -> Finalizing -> Final).
export const mergeOne = (cur, incoming) => {
  const stateWeight = (s) => (s === "final" ? 4 : s === "cancelled" ? 3 : s === "finalizing" ? 2 : s === "failed" ? 1 : 0);
  const curV = Number(cur.serverVersion) || 0;
  const inV = Number(incoming.serverVersion) || 0;
  // A strictly-newer (or only-known) serverVersion is the SERVER's truth, so it may
  // also CLEAR the provisional slot (e.g. a committed segment covers the preview).
  const authoritative = (inV || curV) && inV >= curV;
  const mergePreview = (base) => {
    if (!incoming.preview) base.preview = authoritative ? null : cur.preview || null;
    else base.preview = pickPreview(cur.preview, incoming.preview);
    return base;
  };

  // Authoritative path: the higher serverVersion wins outright.
  if (curV || inV) {
    if (inV > curV) {
      const next = { ...incoming };
      next.segments = mergeSegments(cur.segments, incoming.segments);
      next.translation = pickTranslation(cur.translation, incoming.translation);
      return settlePreview(mergePreview(next));
    }
    if (inV < curV) {
      const keep = { ...cur };
      keep.segments = mergeSegments(cur.segments, incoming.segments);
      return settlePreview(keep);
    }
  }

  if (cur.liveState === "final") return settlePreview({ ...cur, segments: mergeSegments(cur.segments, incoming.segments) });
  if (incoming.liveState === "final") {
    const next = { ...incoming };
    next.segments = mergeSegments(cur.segments, incoming.segments);
    return settlePreview(next);
  }
  const curRev = cur.transcriptRevision || 0;
  const inRev = incoming.transcriptRevision || 0;
  let base;
  if (inRev > curRev) base = { ...incoming };
  else if (inRev < curRev) base = { ...cur };
  else base = stateWeight(incoming.liveState) >= stateWeight(cur.liveState) ? { ...incoming } : { ...cur };
  base.translation = pickTranslation(cur.translation, incoming.translation);
  // Progressive segments merge independently of the revision/state selection.
  base.segments = mergeSegments(cur.segments, incoming.segments);
  return settlePreview(mergePreview(base));
};

// Upsert by _id so ONE session stays ONE bubble.
export const applyLiveMessage = (messages, incoming) => {
  const idx = messages.findIndex((m) => String(m._id) === String(incoming._id));
  if (idx === -1) return [...messages, incoming];
  // A SOFT-DELETED bubble is terminal: a late, queued or replayed live update must
  // never repopulate text that a deletion cleared.
  if (messages[idx]?.isDeleted === true) return messages;
  const copy = messages.slice();
  copy[idx] = mergeOne(messages[idx], incoming);
  return copy;
};

// Apply ONE ephemeral streaming-translation delta to the matching bubble (targeted by
// message id). The bubble identity never changes: ONE evolving voice message.
export const applyLiveDelta = (messages, delta) => {
  if (!delta || !delta.messageId) return messages;
  const idx = messages.findIndex((m) => String(m._id) === String(delta.messageId));
  if (idx === -1) return messages;
  const copy = messages.slice();
  const current = copy[idx];
  // Same terminal rule as applyLiveMessage (deleted bubbles accept no more text).
  if (current?.isDeleted === true) return messages;
  copy[idx] = { ...current, liveDelta: mergeTranslationDelta(current.liveDelta, delta) };
  return copy;
};

// The newest readable text for a live bubble — committed, otherwise the newest streamed
// partial output (so the receiver sees text changing WHILE the sender is still speaking).
export const readableTranslation = (msg) => {
  const tr = (msg && msg.translation) || {};
  const tx = (msg && msg.transcript) || {};
  if (tr.status === "done" && tr.translatedText) return tr.translatedText;
  if (tr.translatedText) return tr.translatedText;
  if (msg && msg.liveDelta && msg.liveDelta.text) return msg.liveDelta.text;
  const segs = progressiveSegments(msg);
  if (segs.length) return segs.map((s) => s.translatedText).join(" ");
  return tx.originalText || "";
};

export const hasReadableTranslation = (msg) =>
  Boolean(msg && msg.translation && msg.translation.translatedText);

// INTERIM-ONLY cancellation: real (but never stable) speech existed, so the recording
// must be shown as UNCONFIRMED — never as "No speech detected".
export const isInterimOnlyCancellation = (msg) =>
  Boolean(msg && msg.liveState === "cancelled" && msg.cancelledReason === "interim_only");

// ---- PROGRESSIVE TRANSLATION OUTPUT (ephemeral deltas) -----------------------
// A partial/streamed translation is identified by (revision, attemptId, seq):
//   - a NEWER revision always wins;
//   - within the SAME attempt, seq must strictly increase;
//   - a NEW attempt at the same revision REPLACES the previous attempt's partial text
//     (never appends onto it);
//   - a durable completed translation supersedes the delta for its revision.
export const mergeTranslationDelta = (cur, delta) => {
  if (!delta || typeof delta.text !== "string") return cur || null;
  const next = {
    revision: Number(delta.revision) || 0,
    attemptId: String(delta.attemptId || ""),
    seq: Number(delta.seq) || 0,
    text: delta.text,
    done: Boolean(delta.done),
    at: Date.now(),
  };
  if (!cur) return next;
  const curRev = Number(cur.revision) || 0;
  if (next.revision > curRev) return next;
  if (next.revision < curRev) return cur; // obsolete output never regresses
  // A COMPLETION delta for the same revision carries the finished text, so it replaces
  // the accumulated partial output even if its sequence is lower.
  if (next.done && next.text) return next;
  if (next.attemptId && cur.attemptId && next.attemptId !== cur.attemptId) {
    return next.seq >= 0 ? next : cur; // new attempt REPLACES the old partial
  }
  return next.seq > (Number(cur.seq) || 0) ? next : cur;
};

export const deltaTranslation = (msg) => (msg && msg.liveDelta ? msg.liveDelta.text || "" : "");

// TRUE when the text a live bubble DISPLAYS comes from the ephemeral streaming delta - i.e.
// a partial translation that may still change. An authoritative FINAL translation, or a
// durable translation at/after the delta's revision, supersedes it.
export const liveDeltaIsNewest = (msg) => {
  const tr = (msg && msg.translation) || {};
  const delta = msg && msg.liveDelta;
  if (!delta || !delta.text) return false;
  // The reconciled FINAL is authoritative: a late partial can never replace it.
  if (tr.forState === "final" && tr.status === "done" && tr.translatedText) return false;
  if (!tr.translatedText) return true; // nothing committed yet: the stream IS the newest text
  // Otherwise the newer REVISION wins, so the receiver really keeps seeing the translation
  // stream sentence by sentence while the sender speaks.
  return (Number(delta.revision) || 0) > (Number(tr.revision) || 0);
};

// The newest readable text for a live bubble: the streaming delta is used while it is NEWER
// than the last committed translation, and a completed/authoritative translation always wins
// over a late or obsolete delta. Nothing is invented when neither exists.
export const readableLiveText = (msg) => {
  const tr = (msg && msg.translation) || {};
  if (tr.translatedText && !liveDeltaIsNewest(msg)) return tr.translatedText;
  const delta = msg && msg.liveDelta;
  if (delta && delta.text) return delta.text;
  return readableTranslation(msg);
};

// A live translation whose source transcript still contains an UNSTABLE hypothesis is
// provisional: it is rendered (so the receiver sees updates immediately) and labelled
// "Live — may change." so it is never mistaken for confirmed content.
export const isProvisionalTranslation = (msg) =>
  Boolean(
    msg &&
      msg.translation &&
      msg.translation.forState === "live" &&
      msg.translation.provisional === true
  );

export const isTranslationFailed = (msg) =>
  Boolean(msg && msg.translation && msg.translation.status === "failed");

// The stored translation predates the latest transcript (or a later attempt failed).
export const isTranslationStale = (msg) => {
  const tr = (msg && msg.translation) || {};
  return Boolean(tr.translatedText) && (tr.revision || 0) < ((msg && msg.transcriptRevision) || 0);
};

export const liveLabel = (state) =>
  state === "live"
    ? "Live"
    : state === "finalizing"
    ? "Finalizing"
    : state === "final"
    ? "Final"
    : state === "interrupted"
    ? "Interrupted"
    : state === "failed"
    ? "Failed"
    : "";
