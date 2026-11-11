// Sentence/segment segmentation for PROGRESSIVE live translation.
//
// `isFinal` from the browser recognizer means a STABLE result, not necessarily a
// complete sentence. A segment is committed when:
//   1. sentence-ending punctuation is present, OR
//   2. a bounded pause passes with no new stable results, OR
//   3. the pending text exceeds a bounded length (cut at a word boundary).
//
// We NEVER invent an ending for unfinished text: the committed text is exactly the
// text that was recognized. Interim (unstable) words stay LOCAL and are never sent.
export const SEGMENT_PAUSE_MS = 1200;
export const MAX_SEGMENT_CHARS = 300;

// Bengali danda, ASCII sentence enders, ellipsis, Arabic question mark.
const ENDS_WITH_PUNCT = /[।.!?…؟]["')\]]?$/u;
const SPLIT_RE = /^([\s\S]*?[।.!?…؟]["')\]]?)\s+([\s\S]*)$/u;

export const createSegmenter = ({ pauseMs = SEGMENT_PAUSE_MS, maxChars = MAX_SEGMENT_CHARS } = {}) => {
  let pending = "";
  let nextIndex = 0;
  const segments = [];

  const emit = (text) => {
    const clean = String(text || "").trim();
    if (!clean) return null;
    const segment = { index: nextIndex, text: clean };
    nextIndex += 1;
    segments.push(segment);
    return segment;
  };

  // Feed a NEW stable (isFinal) chunk. Returns the segments completed by it.
  const pushFinal = (text) => {
    const clean = String(text || "").trim();
    const done = [];
    if (!clean) return done;
    pending = pending ? `${pending} ${clean}` : clean;

    // 1. Complete sentences terminated by punctuation (with more text after them).
    let match = SPLIT_RE.exec(pending);
    while (match) {
      const seg = emit(match[1]);
      if (seg) done.push(seg);
      pending = match[2];
      match = SPLIT_RE.exec(pending);
    }

    // 1b. The buffer ENDS with sentence punctuation: commit it now. This is the
    // common case (the recognizer delivers "Hello there." as a whole chunk) and it
    // must not wait for more speech.
    if (pending && ENDS_WITH_PUNCT.test(pending)) {
      const seg = emit(pending);
      if (seg) done.push(seg);
      pending = "";
      return done;
    }

    // 3. Bounded length without punctuation (word boundary; no invented ending).
    while (pending.length > maxChars) {
      const cut = pending.lastIndexOf(" ", maxChars);
      const head = cut > 0 ? pending.slice(0, cut) : pending.slice(0, maxChars);
      const seg = emit(head);
      if (seg) done.push(seg);
      pending = cut > 0 ? pending.slice(cut + 1) : pending.slice(maxChars);
    }
    return done;
  };

  // 2. Bounded pause elapsed -> commit what we have (still no invented ending).
  const flushOnPause = () => {
    if (!pending.trim()) return null;
    const seg = emit(pending);
    pending = "";
    return seg;
  };

  // Stop: hand back the remaining text so the caller can commit it explicitly.
  const takePending = () => {
    const text = pending;
    pending = "";
    return text.trim();
  };

  const pendingText = () => pending;
  const allSegments = () => segments.map((s) => ({ ...s }));
  const reset = () => {
    pending = "";
    nextIndex = 0;
    segments.length = 0;
  };

  return {
    pushFinal,
    flushOnPause,
    takePending,
    pendingText,
    allSegments,
    reset,
    endsWithPunctuation: (t) => ENDS_WITH_PUNCT.test(String(t || "").trim()),
    get index() {
      return nextIndex;
    },
  };
};
