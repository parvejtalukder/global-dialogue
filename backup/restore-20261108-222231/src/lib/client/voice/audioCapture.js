// Browser audio capture for streaming recognition (containerized WebM/Opus).
//
// Deepgram's documented rule: CONTAINERIZED audio must NOT send `encoding`/`sample_rate`
// (the container header carries them), while RAW audio MUST send both. MediaRecorder
// produces containerized chunks, so we never send encoding parameters on this path.
export const CAPTURE_ERRORS = {
  permission_denied: {
    message:
      "Microphone permission was denied. Allow microphone access for this site, then try again.",
    terminal: true,
  },
  no_input_device: { message: "No microphone input device was found.", terminal: true },
  capture_unsupported: {
    message: "This browser cannot capture streaming microphone audio.",
    terminal: true,
  },
  capture_failed: { message: "Microphone capture failed.", terminal: true },
};

export const describeCaptureError = (error) => {
  const name = (error && error.name) || "";
  if (name === "NotAllowedError" || name === "SecurityError") return { code: "permission_denied", ...CAPTURE_ERRORS.permission_denied };
  if (name === "NotFoundError" || name === "OverconstrainedError") return { code: "no_input_device", ...CAPTURE_ERRORS.no_input_device };
  if (name === "NotSupportedError") return { code: "capture_unsupported", ...CAPTURE_ERRORS.capture_unsupported };
  return { code: "capture_failed", ...CAPTURE_ERRORS.capture_failed };
};

// Containerized MIME preference order (Opus in a container is what Deepgram decodes for
// browser audio without encoding parameters).
export const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/ogg;codecs=opus",
  "audio/webm",
  "audio/mp4",
];

export const pickMimeType = (isTypeSupported) => {
  if (typeof isTypeSupported !== "function") return "";
  return PREFERRED_MIME_TYPES.find((type) => isTypeSupported(type)) || "";
};

export const captureSupported = (w = typeof window !== "undefined" ? window : null) =>
  Boolean(w && w.navigator?.mediaDevices?.getUserMedia && w.MediaRecorder);

// MediaRecorder-based capture that emits chunks WHILE recording (never a file upload).
export const createAudioCapture = ({
  timesliceMs = 250,
  mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : null,
  MediaRecorderImpl = typeof MediaRecorder !== "undefined" ? MediaRecorder : null,
  onChunk = () => {},
  onError = () => {},
  onStop = () => {},
  isTypeSupported = typeof MediaRecorder !== "undefined" ? MediaRecorder.isTypeSupported?.bind(MediaRecorder) : null,
  constraints = {},
} = {}) => {
  let stream = null;
  let recorder = null;
  let stopped = false;

  const cleanup = () => {
    // ALWAYS release the microphone tracks: no capture may survive Stop/teardown.
    try {
      stream?.getTracks?.().forEach((track) => track.stop());
    } catch {
      // ignore
    }
    stream = null;
    recorder = null;
  };

  return {
    mimeType: () => pickMimeType(isTypeSupported),
    capability: () => captureSupported({ navigator: { mediaDevices }, MediaRecorder: MediaRecorderImpl }),
    async start() {
      if (!mediaDevices?.getUserMedia || !MediaRecorderImpl) {
        const described = { code: "capture_unsupported", ...CAPTURE_ERRORS.capture_unsupported };
        onError(described);
        return { ok: false, ...described };
      }
      try {
        stream = await mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            ...constraints,
          },
        });
      } catch (error) {
        const described = describeCaptureError(error);
        onError(described);
        cleanup();
        return { ok: false, ...described };
      }
      const mimeType = pickMimeType(isTypeSupported);
      try {
        recorder = mimeType ? new MediaRecorderImpl(stream, { mimeType }) : new MediaRecorderImpl(stream);
      } catch (error) {
        const described = describeCaptureError(error);
        onError(described);
        cleanup();
        return { ok: false, ...described };
      }
      recorder.ondataavailable = (event) => {
        if (stopped) return;
        if (event.data && event.data.size > 0) onChunk(event.data);
      };
      recorder.onerror = () => onError({ code: "capture_failed", ...CAPTURE_ERRORS.capture_failed });
      recorder.onstop = () => {
        cleanup();
        onStop();
      };
      try {
        recorder.start(timesliceMs); // chunked: audio leaves the browser DURING recording
      } catch (error) {
        const described = describeCaptureError(error);
        onError(described);
        cleanup();
        return { ok: false, ...described };
      }
      return { ok: true, mimeType: recorder.mimeType || mimeType, containerized: true };
    },
    stop() {
      stopped = true;
      try {
        recorder?.stop?.();
      } catch {
        cleanup();
      }
    },
    isActive: () => Boolean(recorder && recorder.state === "recording"),
  };
};
