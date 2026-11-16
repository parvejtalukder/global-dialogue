// Client-side group helpers (pure). Revision-aware merging + reader-language
// selection so history and live events combine consistently.
import { isDeletedMessage } from "../shared/messages.js";

export const mergeTurns = (existing, incoming) => {
  const map = new Map();
  for (const turn of [...(existing || []), ...(incoming || [])]) {
    if (!turn || turn.turnId == null) continue;
    const key = String(turn.turnId);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, turn);
      continue;
    }
    // A DELETE is TERMINAL, whichever copy it came from: a flagged turn always wins over
    // an unflagged one. Without this a stale local/history/live copy could merge its
    // transcript (and translations) back over a message the server already cleared.
    if (isDeletedMessage(prev) && !isDeletedMessage(turn)) continue;
    if (isDeletedMessage(turn)) {
      map.set(key, turn);
      continue;
    }
    const prevFinal = prev.state === "final";
    const nextFinal = turn.state === "final";
    if (nextFinal && !prevFinal) {
      map.set(key, turn);
      continue;
    }
    if (prevFinal && !nextFinal) continue;
    const prevRev = prev.transcript?.transcriptRevision ?? 0;
    const nextRev = turn.transcript?.transcriptRevision ?? 0;
    map.set(key, {
      ...prev,
      ...turn,
      // A higher revision is an EDIT (typed messages) or a newer snapshot (voice), so the
      // newer transcript always wins; an equal revision simply takes the incoming copy.
      transcript: nextRev >= prevRev ? turn.transcript : prev.transcript,
      translations: { ...(prev.translations || {}), ...(turn.translations || {}) },
    });
  }
  return [...map.values()].sort((a, b) => a.turnId - b.turnId);
};

// What a given reader should see, with an accurate source/stale label.
export const readerText = (turn, language) => {
  if (isDeletedMessage(turn)) return { text: "", showing: "source", stale: false };
  const original = turn?.transcript?.originalText || "";
  const lang = (language || "").trim().toLowerCase();
  const source = (turn?.speakerLanguage || "").trim().toLowerCase();
  if (!lang || lang === source) return { text: original, showing: "source", stale: false };
  const tr = turn?.translations?.[lang];
  if (!tr || !tr.text) return { text: original, showing: "source", stale: false };
  if (tr.status === "failed") {
    return { text: tr.text || original, showing: tr.text ? "translated-stale" : "source", stale: true };
  }
  const current = turn?.transcript?.transcriptRevision ?? 0;
  return { text: tr.text, showing: "translated", stale: tr.revision !== current };
};
