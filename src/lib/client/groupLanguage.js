// Pure client helpers for the GROUP's reader language. The language is LOCKED to the
// member's saved profile language (users.language) — the room has NO manual selector —
// so these helpers only decide WHEN history needs preparing, never WHAT a member may
// read. Kept framework-free so the decision logic is unit-testable WITHOUT a DOM/React
// renderer (this repo has none), in the same style as groupActions.js / groupNav.js /
// groupReducer.js.
//
// Server contract: POST /api/groups/[id]/history-language with { language, limit } does TWO
// things: it RECORDS the member's reading language for this room
// (`group_members.historyLanguage`, which is what makes FUTURE turns translate into it) and it
// generates the MISSING per-language translations for the newest turns. It answers
// { language, generated, saved }. It does NOT return turns, so the caller refreshes the
// transcript with a MERGE (never a replace): realtime turns, the other languages already held in
// state, and the reconnect cursor (derived from the newest turn) must all survive a backfill.
//
// Preparing a language can never bypass moderation: it only requests TRANSLATIONS of
// turns that were already accepted through the speaking floor, and `admin` write
// access stays server-authorized. Nothing here decides who may speak.

// One request asks the server to prepare at most this many turns...
export const READER_HISTORY_LIMIT = 20;
// ...and at most this many batches, so a single backfill (on room open, or when the
// profile language changes) stays bounded and cannot burn the server's `history` rate
// limit (5/min) or blow up provider cost.
export const READER_HISTORY_MAX_PAGES = 2;

// Stored profile languages are lowercase ISO codes; request bodies and the DB keys
// in `turn.translations` are compared in that exact shape.
export { normalizeLanguage, sameLanguage } from "../shared/language.js";
import { normalizeLanguage, sameLanguage } from "../shared/language.js";

// The member's reading language: the saved profile language, and nothing else. The
// room has no manual override any more, so a `chosen` value from an older caller is
// IGNORED by contract — the DB profile is the single source of truth. "en" is only a
// defensive fallback: the product does not let a member into chat without a language,
// so an empty profile should not silently disable translation either.
export const resolveReaderLanguage = ({ profile } = {}) =>
  normalizeLanguage(profile) || "en";

export const historyLanguagePath = (groupId) =>
  `/groups/${encodeURIComponent(String(groupId ?? ""))}/history-language`;

// Request descriptor for the generate-on-demand call (apiFetch(path, { method, body })).
export const historyLanguageRequest = ({ groupId, language, limit = READER_HISTORY_LIMIT } = {}) => ({
  path: historyLanguagePath(groupId),
  method: "POST",
  body: JSON.stringify({ language: normalizeLanguage(language), limit }),
});

// Ask the server ONLY when the room is known and the reading language is not the one
// already prepared for it. A resync to the language already in use is a NO-OP: no
// provider work, no rate-limit consumption, no state churn.
export const shouldRequestHistory = ({ groupId, language, previous } = {}) =>
  Boolean(normalizeLanguage(groupId)) &&
  Boolean(normalizeLanguage(language)) &&
  !sameLanguage(language, previous);

// Is there anything a backfill could actually prepare? ONLY turns that already carry text are
// catalysed, so a fresh or empty room has nothing to prepare. The REQUEST is still sent when the
// language changes — it records the member's choice for the room — but a single call is then
// enough, so this helper decides whether to page through older history.
export const hasHistoryToPrepare = ({ turns } = {}) =>
  Array.isArray(turns) && turns.some((turn) => turn?.state === "final");

// A batch that returned a FULL page may have more history to backfill: continue
// (still capped by maxPages). A short page means the server ran out of candidates.
export const nextHistoryPage = ({
  generated,
  limit = READER_HISTORY_LIMIT,
  page = 0,
  maxPages = READER_HISTORY_MAX_PAGES,
} = {}) => Number(page) + 1 < Number(maxPages) && Number(generated) >= Number(limit);

// Human-readable outcome for the header status line. Silent when there was nothing
// to prepare (an already-complete language needs no announcement) or when failed.
export const readerLanguageNotice = ({ generated = 0, language, failed = false } = {}) => {
  if (failed) return "";
  const code = normalizeLanguage(language);
  const made = Number(generated) || 0;
  if (!code || made <= 0) return "";
  return `Prepared ${made} older turn${made === 1 ? "" : "s"} in ${code.toUpperCase()}.`;
};
