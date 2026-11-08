"use client";

/* eslint-disable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */
import { useCallback, useEffect, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
import { toSpeechLocale } from "@/lib/speech/languages";
import {
  canStart,
  classifySpeechError,
  detectSpeechRecognition,
  isCurrentSession,
  ONEND_WATCHDOG_MS,
  shouldStopForVisibility,
  VOICE_STAGE,
} from "@/lib/client/voice/recognition";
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
  const speechLocale = toSpeechLocale(senderLanguage);
  const localeReady = Boolean(speechLocale);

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

  // A confirmation deadline means UNCONFIRMED â€” NEVER a server-side Failed state.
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
  // A changed recognition result â€” INCLUDING `isFinal:false` â€” is submitted IMMEDIATELY:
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
    // because every change was submitted event-driven — interim-only speech therefore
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
    // Final reconciliation covers the WHOLE supported transcript (covered prefix +
    // confirmed text) — never just the current window.
    const originalText = s.pipeline ? s.pipeline.fullText() : s.finals;
    // The unstable hypothesis travels SEPARATELY: if the engine never produced a stable
    // result, the recording is preserved as UNCONFIRMED instead of "No speech detected".
    const provisionalText = s.pipeline ? s.pipeline.provisionalText() : s.interimText;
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
    const rec = s.recog;
    s.recog = null;
    if (rec) {
      s.stopping = true;
      // Bounded recovery: finalize even if onend never arrives.
      s.stopWatchdog = setTimeout(() => {
        if (s.stopping) {
          s.stopping = false;
          mark("onend_watchdog", "timeout");
          // The engine never reported end: capture the tail ourselves so the last
          // sentence is still translated, then finalize.
          if (s.pipeline) s.pipeline.stop();
          void finalize();
        }
      }, ONEND_WATCHDOG_MS);
      try {
        rec.stop(); // drains final results -> onend -> finalize
      } catch {
        if (s.stopWatchdog) clearTimeout(s.stopWatchdog);
        s.stopWatchdog = null;
        s.stopping = false;
        void finalize();
      }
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
      s.recog?.abort?.();
    } catch {
      // ignore
    }
    s.recog = null;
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
    const Ctor = detectSpeechRecognition();
    if (!Ctor) {
      setSupported(false);
      setError("Speech recognition isn't available in this browser. You can still type.");
      mark("unsupported");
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

    // ONE recognizer INSTANCE at a time. A natural engine end inside an explicitly active
    // recording may RESUME recognition (bounded + visible); results are keyed by the
    // recognizer instance, so a resumed engine can never duplicate words.
    let instance = 0;
    let restarts = 0;

    const spawn = () => {
      instance += 1;
      const inst = instance;
      const recog = new Ctor();
      recog.lang = speechLocale;
      recog.continuous = true;
      recog.interimResults = true;
      recog.onresult = (event) => {
        if (!isCurrentSession(gen, s.gen)) return; // stale callback guard
        // EVENT-DRIVEN: EVERY result in this event is handed to the pipeline, which
        // submits a CHANGED cumulative transcript immediately, including isFinal:false.
        // No interval, no debounce, no sentence gate, no Stop requirement.
        const finals = [];
        let hypothesis = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const res = event.results[i];
          const chunk = (res[0] && res[0].transcript) || "";
          if (res.isFinal) finals.push({ index: i, text: chunk });
          else hypothesis += chunk; // a revised hypothesis REPLACES the previous one
        }
        if (!finals.length && !hypothesis) return;
        if (s.pipeline) s.pipeline.pushEvent({ gen, instance: inst, finals, hypothesis });
      };
      recog.onerror = (event) => {
        if (!isCurrentSession(gen, s.gen)) return;
        const info = classifySpeechError(event.error);
        setError(info.message);
        setErrorCode(info.code);
        mark("error", info.code);
        if (info.terminal) {
          // Permission denial / unsupported / audio-capture: TERMINAL. Never restart and
          // never keep submitting work.
          s.active = false;
          s.starting = false;
          if (s.pipeline) s.pipeline.stop();
          clearTimers();
          try {
            s.recog?.abort?.();
          } catch {
            // ignore
          }
          s.recog = null;
          setState(VOICE_STAGE.FAILED);
        }
      };
      recog.onend = () => {
        if (!isCurrentSession(gen, s.gen)) return;
        if (s.stopping) {
          s.stopping = false;
          if (s.stopWatchdog) {
            clearTimeout(s.stopWatchdog);
            s.stopWatchdog = null;
          }
          if (s.pipeline) s.pipeline.stop();
          void finalize();
          return;
        }
        if (s.active && !s.terminal) {
          // The engine ended on its own while the recording is STILL explicitly active: a
          // short pause must not be treated as a user Stop. Resume recognition â€” BOUNDED
          // (restart cap), VISIBLE (diagnostics) and controlled by this session.
          if (restarts < MAX_ENGINE_RESTARTS && !document.hidden) {
            restarts += 1;
            mark("engine_restart", String(restarts));
            if (s.restartTimer) clearTimeout(s.restartTimer);
            s.restartTimer = setTimeout(() => {
              s.restartTimer = null;
              if (!s.active || s.terminal || s.stopping || !isCurrentSession(gen, s.gen)) return;
              // Carry the unconfirmed hypothesis across the instance boundary so the
              // words already spoken cannot be lost when recognition resumes.
              if (s.pipeline) s.pipeline.carryHypothesis();
              spawn();
            }, ENGINE_RESTART_DELAY_MS);
            return;
          }
          // Continuation unavailable/exhausted: preserve recognized content and complete
          // the session instead of losing it.
          s.active = false;
          const hadAccepted =
            Boolean(s.finals.trim()) || Boolean(s.pipeline && s.pipeline.snapshot().interim);
          mark("engine_ended", hadAccepted ? "preserved" : "empty");
          if (s.pipeline) s.pipeline.stop();
          clearTimers();
          s.recog = null;
          if (!hadAccepted) setError("Recognition ended unexpectedly. Tap the mic to try again.");
          void finalize();
        }
      };
      s.recog = recog;
      setState(VOICE_STAGE.LISTENING);
      mark("listening");
      try {
        recog.start();
      } catch {
        s.active = false;
        s.starting = false;
        s.recog = null;
        if (s.pipeline) s.pipeline.stop();
        setState(VOICE_STAGE.FAILED);
        setError("Could not start the microphone.");
        mark("start_throw", "start_failed");
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
      }
    };

    s.active = true;
    s.starting = false;
    spawn();
    s.maxTimer = setTimeout(() => stop(), MAX_SESSION_MS);
  }, [supported, receiverId, speechLocale, finalize, stop, mark, beginPipeline]);


  // Capability detection AFTER mount (post-hydration) â€” no hydration mismatch.
  useEffect(() => {
    setSupported(Boolean(detectSpeechRecognition()));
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
          s.recog?.abort?.();
        } catch {
          // ignore
        }
        s.recog = null;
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
        s.recog?.abort?.();
      } catch {
        // ignore
      }
      s.recog = null;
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
    if (s.active || s.recog) {
      s.active = false;
      s.starting = false;
      clearTimers();
      clearPolling();
      try {
        s.recog?.abort?.();
      } catch {
        // ignore
      }
      s.recog = null;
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

