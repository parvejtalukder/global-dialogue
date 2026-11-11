"use client";

/* eslint-disable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */
import { useCallback, useEffect, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
// NOTE: no browser speech-locale dependency on the P2P path (server-authoritative registry).
import {
  canStart,
  isCurrentSession,
  ONEND_WATCHDOG_MS,
  shouldStopForVisibility,
  VOICE_STAGE,
} from "@/lib/client/voice/recognition";
import { captureSupported, createAudioCapture } from "@/lib/client/voice/audioCapture";
import { createStreamingVoice } from "@/lib/client/voice/streamingVoice";
import { createLivePipeline } from "@/lib/client/voice/livePipeline";
import { recordVoiceEvent, voiceDiagnosticsSnapshot } from "@/lib/client/voice/diagnostics";
import {
  FINALIZE_CONFIRM_DEADLINE_MS,
  FINALIZE_UNCONFIRMED_CODE,
  isAuthoritativeTerminal,
  resolveConfirmationDeadline,
} from "@/lib/client/voice/finalizePolicy";

const MAX_SESSION_MS = 180000; // 180 s cap
// BOUNDED continuation: a natural engine end inside an explicitly active recording may
// restart recognition (never after Stop/revocation/permission denial/backgrounding).
const MAX_ENGINE_RESTARTS = 6;
const ENGINE_RESTART_DELAY_MS = 250;

const newId = () =>
  globalThis.crypto?.randomUUID?.() ||
  `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export default function useLiveVoice({ receiverId, senderLanguage }) {
  // The P2P (Deepgram) path no longer depends on browser speech locales: recognition
  // language is resolved SERVER-side from the saved profile through the capability
  // registry, so the client only requires that a language is set. Unsupported languages
  // are refused by the server with an actionable reason â€” never silently switched.
  const speechLocale = senderLanguage ? String(senderLanguage) : null;
  const localeReady = Boolean(senderLanguage);

  // Capability is resolved AFTER mount so SSR and the FIRST client render agree
  // (no hydration mismatch); the mic button simply renders as unsupported first.
  const [supported, setSupported] = useState(false);
  const [state, setState] = useState(VOICE_STAGE.IDLE);
  const [interim, setInterim] = useState("");
  const [error, setError] = useState("");
  const [errorCode, setErrorCode] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [transcript, setTranscript] = useState("");
  const [canRecheck, setCanRecheck] = useState(false);
  const [diagnostics, setDiagnostics] = useState(() => ({ enabled: false, events: [] }));

  const ref = useRef(null);
  if (ref.current === null) {
    ref.current = {
      recog: null,
      gen: 0, // generation token: invalidates callbacks from prior sessions
      finals: "",
      lastFinal: "",
      revision: 0,
      inFlight: false,
      queued: false,
      session: "",
      active: false,
      starting: false,
      stopping: false,
      done: false,
      terminal: false,
      finalizeSent: false,
      pollTimer: null,
      pollDeadline: 0,
      updateTimer: null,
      maxTimer: null,
      restartTimer: null,
      stopWatchdog: null,
      finalizeWatchdog: null,
      // The ONE event-driven live translation pipeline owns recognition accumulation,
      // revision assignment and backpressure (lib/client/voice/livePipeline.js).
      pipeline: null,
      // The Deepgram streaming runtime for THIS recording (capture + transport + transcript).
      voice: null,
      recogErrorCode: "",
      interimText: "",
      // Bounded prior context for size-rollover chunks (source side only).
      segmentContext: "",
      // Finalization confirmation bookkeeping.
      confirmStartedAt: 0,
      unconfirmed: false,
      lastState: null,
    };
  }
  const s = ref.current;

  const pushDiag = useCallback(() => setDiagnostics(voiceDiagnosticsSnapshot()), []);
  const mark = useCallback(
    (st, code = null) => {
      recordVoiceEvent(st, code, {
        supported,
        active: s.active,
        hasSession: Boolean(s.session),
        localeReady,
      });
      pushDiag();
    },
    [pushDiag, supported, localeReady]
  );

  const clearTimers = () => {
    if (s.restartTimer) clearTimeout(s.restartTimer);
    s.restartTimer = null;
    if (s.updateTimer) clearInterval(s.updateTimer);
    if (s.maxTimer) clearTimeout(s.maxTimer);
    if (s.stopWatchdog) clearTimeout(s.stopWatchdog);
    if (s.finalizeWatchdog) clearTimeout(s.finalizeWatchdog);
    s.updateTimer = null;
    s.maxTimer = null;
    s.stopWatchdog = null;
    s.finalizeWatchdog = null;
  };

  const clearPolling = () => {
    if (s.pollTimer) clearInterval(s.pollTimer);
    s.pollTimer = null;
  };

  // A confirmation deadline means UNCONFIRMED Ã¢â‚¬â€ NEVER a server-side Failed state.
  const armFinalizeWatchdog = useCallback(() => {
    s.confirmStartedAt = Date.now();
    if (s.finalizeWatchdog) clearTimeout(s.finalizeWatchdog);
    s.finalizeWatchdog = setTimeout(() => {
      if (s.terminal) return;
      const decision = resolveConfirmationDeadline({
        elapsedMs: Date.now() - s.confirmStartedAt,
        deadlineMs: FINALIZE_CONFIRM_DEADLINE_MS,
        authoritativeState: null,
      });
      if (decision.kind !== "unconfirmed") return;
      s.unconfirmed = true; // NOT terminal: the control stays usable + Recheck
      setState(VOICE_STAGE.UNCONFIRMED);
      setErrorCode(FINALIZE_UNCONFIRMED_CODE);
      setError("Finalization is not confirmed yet. Check status.");
      setCanRecheck(true);
      mark("finalize_unconfirmed", FINALIZE_UNCONFIRMED_CODE);
    }, FINALIZE_CONFIRM_DEADLINE_MS);
  }, [mark]);

  // Only the authoritative server may set a terminal value; once terminal, a late
  // HTTP response can no longer leave it. A successful authoritative read also
  // CLEARS the obsolete deadline error.
  const applyServerState = (st) => {
    if (!isAuthoritativeTerminal(st)) return false;
    s.terminal = true;
    s.done = true;
    s.lastState = st;
    s.unconfirmed = false;
    if (s.finalizeWatchdog) clearTimeout(s.finalizeWatchdog);
    s.finalizeWatchdog = null;
    setState(st);
    setCanRecheck(false);
    if (st === "final" || st === "cancelled") {
      setError("");
      setErrorCode("");
    }
    mark("server_state", st);
    return true;
  };

  // Bounded authoritative recovery. Guarded against OVERLAPPING polls and bound to
  // the session + generation it started with, so a stale-session response can never
  // be applied to a newer recording.
  const pollStatus = useCallback(
    (opts = {}) => {
      const session = opts.session || s.session;
      if (!session) return;
      const boundGen = s.gen;
      const deadline = Date.now() + (opts.windowMs || 12000);
      s.pollDeadline = deadline;
      if (s.pollTimer) return; // never overlap an existing poll
      const tick = async () => {
        // Superseded session/generation -> stop and ignore anything in flight.
        if (session !== s.session || boundGen !== s.gen) {
          clearPolling();
          return;
        }
        let st = null;
        try {
          const res = await apiFetch(`/messages/live/${encodeURIComponent(session)}`);
          st = res && res.data && res.data.liveState;
        } catch {
          // transient; keep polling until the deadline
        }
        if (session !== s.session || boundGen !== s.gen) {
          clearPolling();
          return;
        }
        if (applyServerState(st)) {
          clearPolling();
          if (st === "failed") setError("Final translation failed. You can retry.");
          if (st === "interrupted") setError("Session was interrupted.");
          return;
        }
        if (Date.now() >= deadline) {
          clearPolling();
          setCanRecheck(true);
          const decision = resolveConfirmationDeadline({
            elapsedMs: Date.now() - (s.confirmStartedAt || 0),
            deadlineMs: FINALIZE_CONFIRM_DEADLINE_MS,
            authoritativeState: null,
          });
          if (decision.kind === "unconfirmed") {
            setState(VOICE_STAGE.UNCONFIRMED);
            setErrorCode(FINALIZE_UNCONFIRMED_CODE);
            setError("Finalization is not confirmed yet. Check status.");
            mark("poll_unconfirmed", FINALIZE_UNCONFIRMED_CODE);
          }
        }
      };
      void tick();
      s.pollTimer = setInterval(() => void tick(), 800);
    },
    [mark]
  );

  // PROGRESSIVE: send ONE committed sentence/segment for immediate translation.
  // Bounded retry; generation-guarded so a superseded session can never send.
  const sendSegment = useCallback(async (segment, gen) => {
    if (!s.session) return { ok: false };
    if (gen != null && !isCurrentSession(gen, s.gen)) return { ok: false, stale: true };
    const body = JSON.stringify({
      index: segment.index,
      revision: segment.index + 1,
      segmentText: segment.text,
      context: s.segmentContext, // bounded source-side context only
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await apiFetch(`/messages/live/${encodeURIComponent(s.session)}/segment`, { method: "POST", body });
        s.segmentContext = `${s.segmentContext} ${segment.text}`.trim().slice(-600);
        return { ok: true };
      } catch {
        if (attempt === 1) return { ok: false };
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
    return { ok: false };
  }, []);

  // Every changed recognition result was ALREADY submitted event-driven, so there is no
  // "tail" to flush: finalization only has to wait (bounded) for pending closed-prefix
  // chunk work to settle.
  const settlePipeline = useCallback(async () => {
    const p = s.pipeline;
    if (!p) return;
    await Promise.race([p.settled(), new Promise((resolve) => setTimeout(resolve, 4000))]);
  }, []);

  // ---- THE event-driven live translation pipeline -------------------------------
  // Created PER RECORDING so its (session, generation) identity is immutable for that
  // recording. It owns recognition accumulation, revision assignment, ONE active
  // request + newest-pending backpressure, bounded retries and 429 handling.
  //
  // A changed recognition result Ã¢â‚¬â€ INCLUDING `isFinal:false` Ã¢â‚¬â€ is submitted IMMEDIATELY:
  // no interval, no debounce timer, no sentence/punctuation gate, no Stop requirement.
  const beginPipeline = useCallback(
    ({ sessionId, gen }) => {
      const p = createLivePipeline({
        apiFetch: (req) => apiFetch(req.path, { method: req.method, body: req.body }),
        onTranscript: (text) => {
          s.finals = text; // mirror for the composer + finalization
          setTranscript(text);
        },
        onInterim: (text) => {
          s.interimText = text;
          setInterim(text);
        },
        onStatus: (status, meta) => {
          mark(status, meta && meta.waitMs ? `wait_${meta.waitMs}` : null);
        },
        onAck: () => mark("live_ack"),
        // SIZE-triggered rollover only (never sentence/punctuation triggered): a closed
        // prefix is translated once, in order, with its index.
        onChunk: (chunk) => sendSegment({ index: chunk.index, text: chunk.text }, gen),
        onError: () => mark("live_failed", "pipeline_error"),
      });
      p.begin({ sessionId, gen });
      s.pipeline = p;
      return p;
    },
    [mark, sendSegment]
  );
  const finalize = useCallback(async () => {
    if (!s.session || s.finalizeSent) return;
    s.finalizeSent = true;
    // No NEW recognition work may start. The newest hypothesis is ALREADY on the server
    // because every change was submitted event-driven â€” interim-only speech therefore
    // needs no special flush path.
    if (s.pipeline) s.pipeline.stop();
    // Coordinate pending closed-prefix (rollover) work with finalization: bounded, and a
    // failure is surfaced rather than silently producing an incomplete transcript.
    await settlePipeline();
    if (s.pipeline && s.pipeline.snapshot().lastOutcome === "chunk_failed") {
      setError("Part of the transcript could not be translated; the full transcript was still submitted.");
      mark("chunk_failed", "segment_failed");
    }
    if (!s.session) return;
    setState(VOICE_STAGE.FINALIZING); // authoritative finalize begins now
    armFinalizeWatchdog();
    // The finalize revision continues the pipeline's monotonic revision space, so a
    // snapshot revision can never be mistaken for the final transcript revision.
    const revision = (s.pipeline ? s.pipeline.snapshot().revision : 0) + 1;
    // GATEWAY mode: the gateway owns the transcript of every revision it submitted, so the
    // client reconciles the text it was told. DIRECT mode: the local pipeline owns it.
    const gatewayMode = Boolean(s.voice && s.voice.mode && s.voice.mode() === "gateway");
    const originalText = gatewayMode
      ? s.voice.transcript()
      : s.pipeline
      ? s.pipeline.fullText()
      : s.finals;
    // The unstable hypothesis travels SEPARATELY: if the engine never produced a stable
    // result, the recording is preserved as UNCONFIRMED instead of "No speech detected".
    const provisionalText = gatewayMode
      ? s.voice.provisional()
      : s.pipeline
      ? s.pipeline.provisionalText()
      : s.interimText;
    mark("finalize_sent");
    // Begin bounded authoritative recovery IMMEDIATELY: the finalize request may be
    // slow or its response lost, so polling runs ALONGSIDE it (never overlapping).
    pollStatus();
    try {
      await apiFetch(`/messages/live/${encodeURIComponent(s.session)}/finalize`, {
        method: "POST",
        body: JSON.stringify({ revision, originalText, provisionalText }),
      });
    } catch {
      // Do NOT assume server failure; reconcile from the authoritative status.
    }
    pollStatus();
  }, [pollStatus, armFinalizeWatchdog, mark, settlePipeline]);

  const stop = useCallback(() => {
    s.active = false;
    // No preview may be issued (or drained) after Stop. The interim text is KEPT so
    // an interim-only recording can still be preserved as provisional/unconfirmed.
    // Recognition work is stopped BEFORE draining: nothing new may be scheduled, while
    // results already delivered are kept (they are on the server already).
    if (s.pipeline) s.pipeline.stop();
    clearTimers();
    setInterim("");
    setState(VOICE_STAGE.STOPPING); // the moment Stop begins
    mark("stop_requested");
    if (s.voice) {
      s.stopping = true;
      // Stop capture, then Finalize the provider stream (documented semantics) so the
      // remaining results still arrive; finalization stays bounded by the watchdog.
      s.stopWatchdog = setTimeout(() => {
        if (s.stopping) {
          s.stopping = false;
          mark("onend_watchdog", "timeout");
          s.voice?.close?.();
          void finalize();
        }
      }, ONEND_WATCHDOG_MS);
      s.voice.stop();
    } else {
      void finalize();
    }
  }, [finalize, mark]);

  const interrupt = useCallback(() => {
    s.active = false;
    s.starting = false;
    s.done = true;
    s.terminal = true;
    s.gen += 1; // invalidate any in-flight callbacks
    if (s.pipeline) s.pipeline.stop(); // revocation: nothing new may be scheduled
    clearTimers();
    clearPolling();
    try {
      s.voice?.close?.();
    } catch {
      // ignore
    }
    s.voice = null;
    if (s.session) {
      void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
    }
    setState(VOICE_STAGE.INTERRUPTED);
    mark("interrupted");
  }, [mark]);


  const start = useCallback(async () => {
    if (!canStart({ supported, active: s.active, starting: s.starting })) return;
    if (!receiverId) return;
    if (!speechLocale) {
      setError("Set your language in your profile to use voice input.");
      return;
    }
    // Resolve capability at ACTION time (never during render) to avoid hydration
    // mismatch and stale module-level constants.
    // Capture capability is now provided by the streaming runtime (getUserMedia +
    // MediaRecorder); the P2P path no longer depends on browser SpeechRecognition.
    if (!captureSupported()) {
      setSupported(false);
      setError("This browser cannot capture streaming microphone audio. You can still type.");
      mark("capture_unsupported");
      return;
    }

    s.starting = true; // synchronous double-start guard (set BEFORE any await)
    s.gen += 1;
    const gen = s.gen;
    setError("");
    setErrorCode("");
    s.finals = "";
    s.lastFinal = "";
    s.segmentContext = "";
    s.interimText = "";
    setTranscript("");
    s.revision = 0;
    s.stopping = false;
    s.done = false;
    s.terminal = false;
    s.finalizeSent = false;
    setCanRecheck(false);
    setState(VOICE_STAGE.STARTING);
    mark("starting");

    const sid = newId();
    s.session = sid;
    setSessionId(sid);

    // Create the session FIRST; if the caller aborts/changes during the await we
    // interrupt it so no ORPHAN session (and no unauthorized content) survives.
    try {
      await apiFetch("/messages/live", {
        method: "POST",
        body: JSON.stringify({ sessionId: sid, receiverId }),
      });
    } catch {
      s.session = "";
      setSessionId("");
      s.starting = false;
      setState(VOICE_STAGE.FAILED);
      setError("Could not start a live session.");
      mark("session_create_failed", "session_create");
      return;
    }
    if (!isCurrentSession(gen, s.gen) || !s.starting) {
      void apiFetch(`/messages/live/${encodeURIComponent(sid)}/interrupt`, { method: "POST" }).catch(() => {});
      return;
    }

    // Bind the ONE event-driven pipeline to THIS recording (immutable session/generation).
    beginPipeline({ sessionId: sid, gen });

    // ---- Deepgram streaming runtime (P2P voice) -------------------------------------
    // Composer mic Ã¢â€ â€™ capture Ã¢â€ â€™ authenticated socket Ã¢â€ â€™ Deepgram Ã¢â€ â€™ immediate cumulative
    // revisions Ã¢â€ â€™ streaming translation Ã¢â€ â€™ the receiver's ONE evolving bubble. Interim
    // text is shared BEFORE any sentence completion, is_final marker or Stop.
    const voice = createStreamingVoice({
      apiFetch: (path, init) => apiFetch(path, init),
      sessionId: sid,
      receiverId,
      captureFactory: createAudioCapture,
      onTranscript: (text) => {
        s.finals = text;
        setTranscript(text);
      },
      onInterim: (text) => {
        s.interimText = text;
        setInterim(text);
      },
      onDelivery: (info) => {
        mark(
          info && info.phase ? String(info.phase) : "delivery",
          info && info.code ? String(info.code) : null
        );
      },
      onError: (error) => {
        s.recogErrorCode = (error && error.code) || "recognition_error";
        setErrorCode(s.recogErrorCode);
        setError(
          error && error.message ? error.message : "Microphone capture or recognition failed."
        );
        mark("recognition_error", s.recogErrorCode);
      },
      onEnd: (info) => {
        // Bounded completion: the microphone is NEVER restarted. Everything recognized was
        // already submitted, so the session is finalized and reconciled in the SAME bubble.
        if (!s.active || s.stopping || s.terminal) return;
        s.active = false;
        if (s.pipeline) s.pipeline.stop();
        clearTimers();
        mark("recognition_ended", info && info.reason ? String(info.reason) : null);
        void finalize();
      },
    });
    s.voice = voice;
    if (s.pipeline) {
      // DIRECT mode submits client-side through the SAME tested pipeline; in GATEWAY mode
      // the gateway submits every revision server-side, so the client must not duplicate it.
      voice.attachPipeline({
        pushEvent: (event) => s.pipeline.pushEvent({ gen, instance: 1, ...event }),
      });
    }
    const started = await voice.start();
    if (!started.ok) {
      s.active = false;
      s.starting = false;
      if (s.pipeline) s.pipeline.stop();
      setState(VOICE_STAGE.FAILED);
      setError(
        started.message ||
          (started.reason === "credential_unavailable"
            ? "Streaming voice is unavailable right now. Nothing was recorded."
            : "Could not start microphone capture.")
      );
      mark("voice_start_failed", started.reason || started.code || "unknown");
      void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
      return;
    }
    setState(VOICE_STAGE.LISTENING);
    mark("listening", started.mode || null);
    s.maxTimer = setTimeout(() => stop(), MAX_SESSION_MS);
  }, [supported, receiverId, speechLocale, finalize, stop, mark, beginPipeline]);


  // Capability detection AFTER mount (post-hydration) Ã¢â‚¬â€ no hydration mismatch.
  useEffect(() => {
    setSupported(captureSupported());
    pushDiag();
  }, [pushDiag]);

  // Backgrounding / navigation safety: never leave the mic running (or a session
  // open) when the tab is hidden, the phone locks, or the page unloads.
  useEffect(() => {
    const onVisibility = () => {
      if (shouldStopForVisibility(document.visibilityState, s.active)) {
        mark("visibility_hidden");
        stop(); // Stop stays reachable; drains finals + finalizes
      }
    };
    const onPageHide = () => {
      if (s.active || s.session) {
        s.active = false;
        s.starting = false;
        s.gen += 1;
        clearTimers();
        try {
          s.voice?.close?.();
        } catch {
          // ignore
        }
        s.voice = null;
        if (s.session) {
          void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
        }
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [stop, mark]);

  // Unmount cleanup: stop mic locally + best-effort interrupt. Never finalize,
  // never silently restart a session.
  useEffect(
    () => () => {
      s.gen += 1;
      s.active = false;
      s.starting = false;
      clearTimers();
      clearPolling();
      try {
        s.voice?.close?.();
      } catch {
        // ignore
      }
      s.voice = null;
      if (s.session) {
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
      }
    },
    []
  );

  const recheck = useCallback(() => {
    setCanRecheck(false);
    setError("");
    pollStatus();
  }, [pollStatus]);

  const retry = useCallback(async () => {
    if (!s.session) return;
    setError("");
    setState(VOICE_STAGE.FINALIZING);
    armFinalizeWatchdog();
    try {
      await apiFetch(`/messages/live/${encodeURIComponent(s.session)}/retry`, { method: "POST" });
    } catch {
      // reconcile from server below
    }
    pollStatus();
  }, [pollStatus, armFinalizeWatchdog]);

  const correct = useCallback(
    async (text) => {
      if (!s.session || typeof text !== "string" || !text.trim()) return;
      setError("");
      // Corrections continue the same monotonic revision space.
      const revision =
        Math.max(s.revision, s.pipeline ? s.pipeline.snapshot().revision : 0) + 1;
      s.revision = revision;
      setState(VOICE_STAGE.FINALIZING);
      armFinalizeWatchdog();
      try {
        await apiFetch(`/messages/live/${encodeURIComponent(s.session)}/correct`, {
          method: "POST",
          body: JSON.stringify({ revision, originalText: text.trim() }),
        });
      } catch {
        // reconcile from server below
      }
      pollStatus();
    },
    [pollStatus, armFinalizeWatchdog]
  );

  // Reset on conversation switch so a session never carries over to another chat.
  useEffect(() => {
    s.gen += 1;
    if (s.active || s.voice) {
      s.active = false;
      s.starting = false;
      clearTimers();
      clearPolling();
      try {
        s.voice?.close?.();
      } catch {
        // ignore
      }
      s.voice = null;
      if (s.session) {
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
      }
    }
    s.session = "";
    s.terminal = false;
    s.finalizeSent = false;
    s.done = false;
    setSessionId("");
    setInterim("");
    setTranscript("");
    setError("");
    setErrorCode("");
    setCanRecheck(false);
    setState(VOICE_STAGE.IDLE);
  }, [receiverId]);

  return {
    supported,
    state,
    interim,
    error,
    errorCode,
    sessionId,
    transcript,
    localeReady,
    canRecheck,
    diagnostics,
    start,
    stop,
    interrupt,
    recheck,
    retry,
    correct,
  };
}

