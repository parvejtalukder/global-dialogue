// Client-side group helpers (pure). Revision-aware merging + reader-language
// selection so history and live events combine consistently.
import { isDeletedMessage } from "../shared/messages.js";
import { normalizeLanguage, sameLanguage } from "../shared/language.js";

// PER-LANGUAGE, REVISION-AWARE TRANSLATION MERGE.
//
// A live turn emits MANY translations for the same language (one per speech revision), and
// socket delivery can reorder them. Rules:
//   - an OLDER revision never overwrites a newer one (the stale payload is dropped);
//   - at an EQUAL revision a completed translation wins over a pending/failed placeholder,
//     so a transient failure can never erase readable text;
//   - at an EQUAL revision a "final" result wins over a "live" one;
//   - a language we have never seen is always accepted.
// The merge is pure and idempotent, so replaying the same event changes nothing.
export const mergeTranslations = (prev = {}, next = {}) => {
  const out = { ...(prev || {}) };
  for (const [lang, incoming] of Object.entries(next || {})) {
    if (!lang || !incoming) continue;
    const current = out[lang];
    if (!current) {
      out[lang] = incoming;
      continue;
    }
    const incomingRev = Number(incoming.revision ?? 0);
    const currentRev = Number(current.revision ?? 0);
    if (incomingRev < currentRev) continue; // stale: never resurrect older text
    if (incomingRev === currentRev) {
      if (current.status === "done" && incoming.status !== "done") continue;
      if (current.mode === "final" && incoming.mode !== "final") continue;
    }
    out[lang] = incoming;
  }
  return out;
};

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
      // Per-language guard: an out-of-order (older) translation payload is dropped instead of
      // overwriting newer live text.
      translations: mergeTranslations(prev.translations, turn.translations),
    });
  }
  return [...map.values()].sort((a, b) => a.turnId - b.turnId);
};

// What a given reader should see, with an accurate source/stale label.
export const readerText = (turn, language) => {
  if (isDeletedMessage(turn)) return { text: "", showing: "source", stale: false };
  const original = turn?.transcript?.originalText || "";
  const lang = normalizeLanguage(language);
  const source = normalizeLanguage(turn?.speakerLanguage);
  if (!lang || sameLanguage(lang, source)) return { text: original, showing: "source", stale: false };
  const translations = turn?.translations || {};
  const tr = translations[lang] || Object.entries(translations).find(([key]) => sameLanguage(key, lang))?.[1];
  if (!tr || !tr.text) return { text: original, showing: "source", stale: false };
  if (tr.status === "failed") {
    return { text: tr.text || original, showing: tr.text ? "translated-stale" : "source", stale: true };
  }
  const current = turn?.transcript?.transcriptRevision ?? 0;
  return { text: tr.text, showing: "translated", stale: tr.revision !== current };
};
