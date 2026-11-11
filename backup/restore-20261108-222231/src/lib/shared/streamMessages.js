// Shared Deepgram streaming message parser (used by the server gateway AND the browser
// transport — no duplication, no secrets, no provider body logging).
export const parseStreamMessage = (raw) => {
  let msg;
  try {
    msg = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { kind: "invalid" };
  }
  if (!msg || typeof msg !== "object") return { kind: "invalid" };
  if (msg.type === "UtteranceEnd") return { kind: "utterance_end" };
  if (msg.type === "SpeechStarted") return { kind: "speech_started" };
  if (msg.type === "Metadata") return { kind: "metadata" };
  if (msg.type !== "Results") return { kind: "other", type: String(msg.type || "") };
  const alt = msg.channel && msg.channel.alternatives && msg.channel.alternatives[0];
  return {
    kind: "results",
    transcript: (alt && alt.transcript) || "",
    // `is_final`: definitive transcript of the audio up to that point.
    isFinal: msg.is_final === true,
    // `speech_final`: the utterance ended — used ONLY to reconcile, never to gate.
    speechFinal: msg.speech_final === true,
    duration: Number(msg.duration) || 0,
    start: Number(msg.start) || 0,
  };
};
