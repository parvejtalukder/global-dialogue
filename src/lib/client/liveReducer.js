// Pure client-side reducer for live voice bubbles (no React/DOM). Testable offline.
export const isTerminal = (s) => s === "final" || s === "failed";

export const pickTranslation = (a = {}, b = {}) => {
  const ra = a.revision || 0;
  const rb = b.revision || 0;
  if (rb > ra) return b;
  if (ra > rb) return a;
  const score = (t) => (t.translatedText ? 2 : 0) + (t.status === "done" ? 1 : 0);
  return score(b) > score(a) ? b : a;
};

// Merge a newer payload into an existing live bubble WITHOUT regression.
// Only FINAL is terminal; FAILED may still transition to Finalizing/Final (retry).
export const mergeOne = (cur, incoming) => {
  if (cur.liveState === "final") return cur; // Final is terminal
  if (incoming.liveState === "final") return incoming;
  const curRev = cur.transcriptRevision || 0;
  const inRev = incoming.transcriptRevision || 0;
  const weight = (s) => (s === "finalizing" ? 2 : s === "failed" ? 1 : 0);
  let base;
  if (inRev > curRev) base = { ...incoming };
  else if (inRev < curRev) base = { ...cur };
  else
    base =
      weight(incoming.liveState) >= weight(cur.liveState)
        ? { ...incoming }
        : { ...cur };
  base.translation = pickTranslation(cur.translation, incoming.translation);
  return base;
};

// Upsert by _id so ONE session stays ONE bubble.
export const applyLiveMessage = (messages, incoming) => {
  const idx = messages.findIndex((m) => String(m._id) === String(incoming._id));
  if (idx === -1) return [...messages, incoming];
  const copy = messages.slice();
  copy[idx] = mergeOne(messages[idx], incoming);
  return copy;
};

// Latest readable translation; falls back to the source transcript while pending.
export const readableTranslation = (msg) => {
  const tr = (msg && msg.translation) || {};
  const tx = (msg && msg.transcript) || {};
  if (tr.status === "done" && tr.translatedText) return tr.translatedText;
  if (tr.translatedText) return tr.translatedText;
  return tx.originalText || "";
};

export const hasReadableTranslation = (msg) =>
  Boolean(msg && msg.translation && msg.translation.translatedText);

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
