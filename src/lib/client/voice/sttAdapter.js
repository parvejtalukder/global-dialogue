// Browser speech-to-text adapter for the Virtual Show.
//
// The meeting currently captures captions with the browser SpeechRecognition engine
// while LiveKit carries the untouched original voice. This module is the SWAP POINT
// for a future server-side streaming STT worker (LiveKit track -> Soniox / Azure
// Speech). Callers should depend on this adapter, not on `window.SpeechRecognition`
// directly, so the capture backend can change without rewriting the show UI.
import {
  classifySpeechError,
  detectSpeechRecognition,
} from "./recognition.js";

export const STT_BACKEND = {
  BROWSER: "browser",
  SERVER_STREAM: "server-stream",
};

export const detectSttBackend = (w = typeof window !== "undefined" ? window : null) =>
  detectSpeechRecognition(w) ? STT_BACKEND.BROWSER : null;

export const isBrowserSttAvailable = (w) => Boolean(detectSpeechRecognition(w));

export const speechUnavailableMessage = () =>
  "Live captions need speech recognition, which this browser does not provide. You can still hear everyone; typed captions return when the show ends.";

// Create one browser recognition session. The returned object is intentionally small
// so a server-stream adapter can later expose the same start/stop/on* surface.
export const createBrowserSttSession = ({
  language,
  onResult,
  onError,
  onEnd,
  RecognitionCtor = detectSpeechRecognition(),
} = {}) => {
  if (!RecognitionCtor) return null;
  const rec = new RecognitionCtor();
  rec.continuous = true;
  rec.interimResults = true;
  if (language) rec.lang = language;
  rec.onresult = onResult || null;
  rec.onerror = (event) => {
    onError?.(classifySpeechError(event?.error), event);
  };
  rec.onend = onEnd || null;
  return rec;
};
