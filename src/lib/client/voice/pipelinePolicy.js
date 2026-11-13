// Bounded-window policy for the event-driven live pipeline (pure, testable).
//
// The live path sends the CUMULATIVE transcript (confirmed + current hypothesis) on
// every change. Size bounds exist so a very long utterance still keeps updating the
// receiver WITHOUT the transcript being silently cut at a small limit.
import { joinWithoutOverlap } from "./recognition.js";

export const MAX_LIVE_TEXT = 4000; // matches the server-side transcript bound
export const ROLLOVER_CHARS = 3000; // close a covered prefix before the hard bound

// confirmed + interim, OVERLAP-TRIMMED: a mobile engine that re-echoes words it already
// confirmed must never make those words appear twice in the live text.
export const composeCoveredWindow = ({ confirmed = "", interim = "" } = {}) =>
  joinWithoutOverlap(confirmed, interim);

// Size-triggered rollover — deliberately NOT punctuation/sentence triggered, and the
// cut is made at a WORD boundary so no word is split. Returns null while the transcript
// still fits the window.
export const planRollover = ({ confirmed = "", interim = "", maxChars = ROLLOVER_CHARS } = {}) => {
  const text = String(confirmed || "");
  if (text.length <= maxChars) return null;
  const window = text.slice(0, maxChars);
  const cut = window.lastIndexOf(" ");
  const head = cut > 0 ? window.slice(0, cut) : window;
  const rest = text.slice(head.length).trimStart();
  return { closed: head.trim(), rest };
};
