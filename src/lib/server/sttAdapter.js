// Server-side streaming STT boundary for the Virtual Show.
//
// TODAY: captions are produced on each speaker's device (browser SpeechRecognition)
// and posted as speaker-scoped turns. LiveKit continues to carry the original audio
// untouched.
//
// NEXT: a sidecar can subscribe to LiveKit audio tracks and stream partial/final
// transcripts into the SAME turn lifecycle (`startRecording` / `snapshot` /
// `finalizeTurn`). This module is the adapter those workers should call; it does
// not open an SFU subscription by itself.
export const STT_SIDECAR = {
  enabled: () => String(process.env.SHOW_STT_SIDECAR || "").trim() === "1",
  provider: () => String(process.env.SHOW_STT_PROVIDER || "azure-speech").trim() || "azure-speech",
};

export const describeSttSidecar = () => ({
  enabled: STT_SIDECAR.enabled(),
  provider: STT_SIDECAR.provider(),
  ingest: "livekit-audio-track",
  turnContract: ["startRecording", "snapshot", "finalizeTurn"],
});

// Placeholder ingest used by tests and by a future worker. A real implementation
// would accept `{ groupId, speakerId, sessionId, pcmOrOpusChunk, isFinal }` and
// forward text into the group turn APIs.
export const ingestStreamingTranscript = async ({
  groupService,
  actor,
  groupId,
  turnId,
  sessionId,
  revision,
  originalText,
  isFinal = false,
} = {}) => {
  if (!groupService || !actor || !groupId || turnId == null || !sessionId) {
    const error = new Error("Streaming STT ingest is missing turn scope.");
    error.code = "stt_ingest_invalid";
    throw error;
  }
  if (isFinal) {
    return groupService.finalizeTurn({ actor, groupId, turnId, sessionId, revision, originalText });
  }
  return groupService.snapshot({ actor, groupId, turnId, sessionId, revision, originalText });
};
