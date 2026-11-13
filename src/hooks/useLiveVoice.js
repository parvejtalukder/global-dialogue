"use client";

/* eslint-disable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */
import { useCallback, useEffect, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
import {
  canStart,
  classifySpeechError,
  detectSpeechRecognition,
  isCurrentSession,
  ONEND_WATCHDOG_MS,
  shouldStopForVisibility,
  VOICE_STAGE,
} from "@/lib/client/voice/recognition";
import { toSpeechLocale } from "@/lib/speech/languages";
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

// DETACH + ABORT a browser recognizer. Detaching FIRST guarantees a queued or late callback
// can never touch this recording again. abort() then releases the microphone even when the
// engine already fired onend - the mobile case: the session ended while its audio session is
// still alive, and the old object would otherwise keep streaming results into the SAME
// pipeline, which is what made every phrase appear two or three times.
const releaseRecognizer = (rec) => {
  if (!rec) return;
  try {
    rec.onresult = null;
    rec.onerror = null;
    rec.onend = null;
    rec.onstart = null;
    rec.onaudiostart = null;
    rec.onspeechend = null;
  } catch {
    // A host object may be frozen; the abort below is still attempted.
  }
  try {
    rec.abort?.();
  } catch {
    // Already ended or aborted: nothing left to release.
  }
};

const newId = () =>
  globalThis.crypto?.randomUUID?.() ||
  `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export default function useLiveVoice({ receiverId, senderLanguage }) {
  // Recognition runs in the BROWSER (SpeechRecognition / webkitSpeechRecognition); no audio
  // or credential ever leaves the client. The recognition language is the SENDER's saved DB
  // language, mapped to a browser locale (see src/lib/speech/languages.js). A locale the
  // browser does not support surfaces as a distinct `language-not-supported` error — never a
  // silent English fallback.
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
      // ---- SEND trigger bookkeeping (Send and Stop share ONE handoff path) --------------
      sending: false, // a Send is already in progress: a second press can never double-send
      stopRequested: false, // Send pressed while the session was still being created
      locked: null, // the FROZEN source transcript handed to the translation API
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
      // Kept for the browser recognizer instance of THIS recording (assigned in start()).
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

  // A confirmation deadline means UNCONFIRMED — NEVER a server-side Failed state.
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
    // Bounded wait for pending segment work. The fallback timer is CLEARED as soon as the
    // pipeline settles, so a finalized recording never leaves a live timer (or an event
    // loop that stays busy for seconds) behind it.
    let fallback = null;
    const deadline = new Promise((resolve) => {
      fallback = setTimeout(resolve, 4000);
    });
    try {
      await Promise.race([p.settled(), deadline]);
    } finally {
      if (fallback) clearTimeout(fallback);
      fallback = null;
    }
  }, []);

  // ---- THE event-driven live translation pipeline -------------------------------
  // Created PER RECORDING so its (session, generation) identity is immutable for that
  // recording. It owns recognition accumulation, revision assignment, ONE active
  // request + newest-pending backpressure, bounded retries and 429 handling.
  //
  // A changed recognition result — INCLUDING `isFinal:false` — is submitted IMMEDIATELY:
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
    // 3) LOCK IN THE COMPLETE SOURCE TRANSCRIPT. The snapshot is taken ONCE, here, and used
    // for the handoff below - so a late/duplicate/re-emitted recognition result can never
    // change the text that is submitted. lock() also stops all further scheduling.
    if (s.pipeline && !s.locked) s.locked = s.pipeline.lock();
    // No NEW recognition work may start now. The newest hypothesis is ALREADY on the server
    // because every change was submitted event-driven, so interim-only speech needs no
    // special flush path - lock() above froze the transcript handed off below, and
    // coordinate pending closed-prefix (rollover) work with finalization: bounded, and a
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
    const locked = s.locked;
    const revision =
      (locked ? locked.revision : s.pipeline ? s.pipeline.snapshot().revision : 0) + 1;
    // The complete supported transcript: covered prefix + confirmed text (the unstable
    // hypothesis travels separately as provisionalText).
    const originalText = locked
      ? locked.originalText
      : s.pipeline
      ? s.pipeline.fullText()
      : s.finals;
    const provisionalText = locked
      ? locked.provisionalText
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

  // ============================ SEND & FINALIZATION TRIGGER ============================
  // ONE handoff path, shared by the Send button, the mic's Stop state, the session cap, the
  // visibility watchdog and the engine's own end:
  //   1. capture is stopped IMMEDIATELY - recognition.stop(), never abort(), because stop()
  //      is what makes the engine hand over the phrase still being spoken;
  //   2. pending speech chunks are DRAINED: the engine's last final results are still
  //      accumulated (pipeline.beginDrain()) even though no new translation work is started;
  //   3. the complete source transcript is LOCKED IN (pipeline.lock()) - a frozen snapshot
  //      that no later recognition result may mutate;
  //   4. the locked transcript is handed to the translation/submission API
  //      (POST /messages/live/:sessionId/finalize), which translates it and persists Final.
  const send = useCallback(() => {
    // Idempotent: a double press (or Enter immediately after a click) never double-sends.
    if (s.terminal || s.finalizeSent || s.sending) return false;
    // Send pressed while the session is STILL BEING CREATED (s.session is assigned before the
    // creation request resolves): remember the intent and let start() complete the handoff as
    // soon as the session exists. Finalizing now would race an uncreated session and leave a
    // recording running on top of an already-finished one.
    if (s.starting) {
      s.stopRequested = true;
      return false;
    }
    if (!s.session) return false;
    s.sending = true;
    s.active = false;
    // 1) FREEZE GROWTH IMMEDIATELY: no new cumulative/rollover translation work may start
    // (the finalize request supersedes it), while drained results are still accepted.
    if (s.pipeline) s.pipeline.beginDrain();
    clearTimers();
    // The hypothesis is already on the server as provisionalText/preview, so the composer's
    // interim area is cleared; an interim-only recording stays preserved as provisional.
    setInterim("");
    setState(VOICE_STAGE.STOPPING); // the moment Send/Stop begins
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
          void finalize(); // 3) lock + 4) hand off
        }
      }, ONEND_WATCHDOG_MS);
      try {
        rec.stop(); // 2) drains remaining speech -> onend -> 3) lock -> 4) hand off
      } catch {
        if (s.stopWatchdog) clearTimeout(s.stopWatchdog);
        s.stopWatchdog = null;
        s.stopping = false;
        void finalize();
      }
    } else {
      // Nothing to drain (no live recognizer): lock + hand off what is already recognized.
      void finalize();
    }
    return true;
  }, [finalize, mark]);

  // Stop IS Send: one path, one guarantee - the mic button's Stop state must not diverge
  // from the Send button (both stop capture, drain, lock and hand off).
  const stop = send;

  const interrupt = useCallback(() => {
    s.active = false;
    s.starting = false;
    s.done = true;
    s.terminal = true;
    s.gen += 1; // invalidate any in-flight callbacks
    if (s.pipeline) s.pipeline.stop(); // revocation: nothing new may be scheduled
    clearTimers();
    clearPolling();
    releaseRecognizer(s.recog);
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
    s.segmentContext = "";
    s.interimText = "";
    setTranscript("");
    s.revision = 0;
    s.stopping = false;
    s.done = false;
    s.terminal = false;
    s.finalizeSent = false;
    s.sending = false;
    s.stopRequested = false;
    s.locked = null;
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

    // Send was pressed while the session was still being created: honour it NOW instead of
    // silently swallowing the press. Nothing was spoken yet, so the server resolves this to
    // its explicit no-speech outcome (cancelled) rather than a fake "Listening" bubble.
    if (s.stopRequested) {
      s.stopRequested = false;
      s.starting = false;
      s.active = false;
      setState(VOICE_STAGE.STOPPING);
      mark("send_before_session", "deferred");
      void finalize(); // lock (empty) + hand off -> server: no speech
      return;
    }

    // ---- Browser SpeechRecognition runtime (restored P2P voice) ---------------------
    // Mic click → SpeechRecognition/webkitSpeechRecognition → live interim transcript →
    // immediate cumulative submission (interim INCLUDED) → progressive translation → the
    // receiver's ONE evolving bubble. Nothing waits for isFinal, punctuation, silence or
    // Stop, and there is no fixed submission interval or trailing debounce.
    let instance = 0; // recognizer instance id: results are keyed by (gen, instance, index)
    let restarts = 0; // BOUNDED, explicit continuation attempts

    const spawn = () => {
      // A new instance SUPERSEDES the previous one. On mobile the engine frequently ends
      // while its audio session is still alive (audio-focus change, interruption, journal
      // expiry), so the old object must be detached AND aborted BEFORE the new one starts:
      // otherwise two engines stream into the SAME pipeline and every phrase is recognized
      // twice (the "hello hello hello" duplication).
      releaseRecognizer(s.recog);
      instance += 1;
      const inst = instance;
      const recog = new Ctor();
      recog.lang = speechLocale;
      recog.continuous = true;
      // Interim results are REQUIRED: they are what drives live translation while speaking.
      recog.interimResults = true;
      recog.maxAlternatives = 1;
      recog.onresult = (event) => {
        if (inst !== instance) return; // superseded engine: never feed this pipeline
        if (!isCurrentSession(gen, s.gen)) return; // stale callback guard
        // EVENT-DRIVEN: every result in this event goes to the pipeline, which submits a
        // CHANGED cumulative transcript immediately — including isFinal:false.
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
        if (inst !== instance) return; // superseded engine: ignore its errors
        if (!isCurrentSession(gen, s.gen)) return;
        const info = classifySpeechError(event.error);
        s.recogErrorCode = info.code;
        setError(info.message);
        setErrorCode(info.code);
        mark("error", info.code);
        if (info.terminal) {
          // Permission denied / unsupported / audio-capture: TERMINAL. Never restart, never
          // keep submitting, and release the recognizer.
          s.active = false;
          s.starting = false;
          if (s.pipeline) s.pipeline.stop();
          clearTimers();
          releaseRecognizer(s.recog);
          s.recog = null;
          setState(VOICE_STAGE.FAILED);
        }
      };
      recog.onend = () => {
        if (inst !== instance) return; // superseded engine: it must not restart anything
        if (!isCurrentSession(gen, s.gen)) return;
        if (s.stopping) {
          s.stopping = false;
          if (s.stopWatchdog) {
            clearTimeout(s.stopWatchdog);
            s.stopWatchdog = null;
          }
          // The engine has handed over its last results (they were accumulated during the
          // drain, not discarded). finalize() locks the transcript and hands it off.
          void finalize();
          return;
        }
        if (s.active && !s.terminal) {
          // The engine ended on its own. Continuous recognition is NOT guaranteed to stay
          // open, so continuation is EXPLICIT, BOUNDED (cap) and VISIBLE (diagnostics) and
          // belongs to this session only — never to Stop/revocation/backgrounding.
          if (restarts < MAX_ENGINE_RESTARTS && !document.hidden) {
            restarts += 1;
            mark("engine_restart", String(restarts));
            if (s.restartTimer) clearTimeout(s.restartTimer);
            s.restartTimer = setTimeout(() => {
              s.restartTimer = null;
              if (inst !== instance) return; // superseded engine's timer: never respawn
              if (!s.active || s.terminal || s.stopping || !isCurrentSession(gen, s.gen)) return;
              // Carry the unconfirmed hypothesis across the instance boundary so speech
              // already recognized is not lost (it stays provisional, never confirmed).
              if (s.pipeline) s.pipeline.carryHypothesis();
              spawn();
            }, ENGINE_RESTART_DELAY_MS);
            return;
          }
          // Continuation unavailable/exhausted: preserve what was recognized, keep the
          // provisional provenance, and complete the session (the user can start again).
          s.active = false;
          const hadAccepted =
            Boolean(s.finals.trim()) || Boolean(s.pipeline && s.pipeline.snapshot().interim);
          mark("engine_ended", hadAccepted ? "preserved" : "empty");
          if (s.pipeline) s.pipeline.stop();
          clearTimers();
          releaseRecognizer(s.recog);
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
        releaseRecognizer(s.recog); // a partially started engine must be released too
        s.recog = null;
        if (s.pipeline) s.pipeline.stop();
        setState(VOICE_STAGE.FAILED);
        setError("Could not start the microphone. Check your browser's microphone permission.");
        mark("start_throw", "start_failed");
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
      }
    };

    s.active = true;
    s.starting = false;
    spawn();
    s.maxTimer = setTimeout(() => stop(), MAX_SESSION_MS);
  }, [supported, receiverId, speechLocale, finalize, stop, mark, beginPipeline]);


  // Capability detection AFTER mount (post-hydration) — no hydration mismatch.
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
        releaseRecognizer(s.recog);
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
      releaseRecognizer(s.recog);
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
      releaseRecognizer(s.recog);
      s.recog = null;
      if (s.session) {
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, { method: "POST" }).catch(() => {});
      }
    }
    s.session = "";
    s.terminal = false;
    s.finalizeSent = false;
    s.done = false;
    s.sending = false;
    s.stopRequested = false;
    s.locked = null;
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
    // Send & finalization trigger: stop capture -> drain pending speech -> lock the complete
    // source transcript -> hand it to the translation/submission API. `stop` is the SAME
    // function (the mic's Stop state and the Send button can never diverge).
    send,
    stop,
    interrupt,
    recheck,
    retry,
    correct,
  };
}

