"use client";

/* eslint-disable react-hooks/exhaustive-deps, react-hooks/set-state-in-effect */
import { useCallback, useEffect, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
import { toSpeechLocale } from "@/lib/speech/languages";

const SR =
  typeof window !== "undefined"
    ? window.SpeechRecognition || window.webkitSpeechRecognition
    : undefined;

const MAX_SESSION_MS = 180000; // 180 s cap
const UPDATE_INTERVAL_MS = 1500; // coalesced stable-snapshot cadence

const newId = () =>
  globalThis.crypto?.randomUUID?.() ||
  `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const ERR = {
  "not-allowed": "Microphone permission denied.",
  "service-not-allowed": "Speech recognition is not allowed.",
  "audio-capture": "No microphone was found.",
  "no-speech": "No speech detected.",
  network: "Network error during recognition.",
  aborted: "Recognition stopped.",
};

export default function useLiveVoice({ receiverId, senderLanguage }) {
  const supported = Boolean(SR);
  const speechLocale = toSpeechLocale(senderLanguage);
  const localeReady = Boolean(speechLocale);
  const [state, setState] = useState("idle");
  const [interim, setInterim] = useState("");
  const [error, setError] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [transcript, setTranscript] = useState("");
  const [canRecheck, setCanRecheck] = useState(false);

  const ref = useRef(null);
  if (ref.current === null) {
    ref.current = {
      recog: null,
      finals: "",
      revision: 0,
      lastSentLen: -1,
      inFlight: false,
      queued: false,
      session: "",
      active: false,
      stopping: false,
      done: false,
      terminal: false,
      finalizeSent: false,
      pollTimer: null,
      pollDeadline: 0,
      updateTimer: null,
      maxTimer: null,
    };
  }
  const s = ref.current;

  const clearTimers = () => {
    if (s.updateTimer) clearInterval(s.updateTimer);
    if (s.maxTimer) clearTimeout(s.maxTimer);
    s.updateTimer = null;
    s.maxTimer = null;
  };

  const clearPolling = () => {
    if (s.pollTimer) clearInterval(s.pollTimer);
    s.pollTimer = null;
  };

  // Only the authoritative server state may set a terminal value; once terminal,
  // nothing (e.g. a delayed HTTP response) can leave it.
  const applyServerState = (st) => {
    if (st === "final" || st === "failed" || st === "interrupted") {
      s.terminal = true;
      s.done = true;
      setState(st);
      return true;
    }
    return false;
  };

  // Bounded authenticated session-status recovery (also covers missed events).
  const pollStatus = useCallback(() => {
    if (!s.session) return;
    s.pollDeadline = Date.now() + 12000;
    if (s.pollTimer) return;
    const tick = async () => {
      try {
        const res = await apiFetch(`/messages/live/${encodeURIComponent(s.session)}`);
        const st = res && res.data && res.data.liveState;
        if (applyServerState(st)) {
          clearPolling();
          setCanRecheck(false);
          if (st === "failed") setError("Final translation failed. You can retry.");
          if (st === "interrupted") setError("Session was interrupted.");
          return;
        }
      } catch {
        // transient; keep polling until the deadline
      }
      if (Date.now() >= s.pollDeadline) {
        clearPolling();
        setCanRecheck(true);
        setError("Could not confirm completion.");
      }
    };
    void tick();
    s.pollTimer = setInterval(() => void tick(), 800);
  }, []);

  const sendSnapshot = useCallback(async () => {
    if (!s.session || s.done) return;
    if (s.finals.length === s.lastSentLen) return;
    if (s.inFlight) {
      s.queued = true; // retain the newest queued snapshot
      return;
    }
    s.inFlight = true;
    const revision = ++s.revision;
    const originalText = s.finals;
    s.lastSentLen = originalText.length;
    try {
      await apiFetch(`/messages/live/${encodeURIComponent(s.session)}`, {
        method: "PATCH",
        body: JSON.stringify({ revision, originalText }),
      });
    } catch {
      // Non-fatal: the next snapshot carries the full transcript again.
    } finally {
      s.inFlight = false;
      if (s.queued) {
        s.queued = false;
        void sendSnapshot();
      }
    }
  }, []);

  const finalize = useCallback(async () => {
    if (!s.session || s.finalizeSent) return;
    s.finalizeSent = true;
    setState("finalizing"); // authoritative finalize begins now
    const revision = ++s.revision;
    const originalText = s.finals;
    try {
      await apiFetch(`/messages/live/${encodeURIComponent(s.session)}/finalize`, {
        method: "POST",
        body: JSON.stringify({ revision, originalText }),
      });
    } catch {
      // Do NOT assume server failure; reconcile from the authoritative status.
    }
    pollStatus();
  }, []);

  const stop = useCallback(() => {
    s.active = false;
    clearTimers();
    setInterim("");
    setState("finalizing"); // immediate, the moment Stop begins
    if (s.recog) {
      s.stopping = true;
      try {
        s.recog.stop();
      } catch {
        void finalize();
      }
    } else {
      void finalize();
    }
  }, [finalize]);

  const interrupt = useCallback(() => {
    s.active = false;
    s.done = true;
    s.terminal = true;
    clearTimers();
    clearPolling();
    try {
      s.recog?.abort?.();
    } catch {
      // ignore
    }
    if (s.session) {
      void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, {
        method: "POST",
      }).catch(() => {});
    }
    setState("interrupted");
  }, []);

  const start = useCallback(async () => {
    if (!supported || s.active) return;
    if (!receiverId) return;
    if (!speechLocale) {
      setError("Set your language in your profile to use voice input.");
      return;
    }
    setError("");
    s.finals = "";
    setTranscript("");
    s.revision = 0;
    s.lastSentLen = -1;
    s.inFlight = false;
    s.queued = false;
    s.stopping = false;
    s.done = false;
    s.terminal = false;
    s.finalizeSent = false;
    s.canRecheck = false;
    setCanRecheck(false);
    const sid = newId();
    s.session = sid;
    setSessionId(sid);
    try {
      await apiFetch("/messages/live", {
        method: "POST",
        body: JSON.stringify({ sessionId: sid, receiverId }),
      });
    } catch {
      s.session = "";
      setSessionId("");
      setError("Could not start a live session.");
      return;
    }

    const recog = new SR();
    recog.lang = speechLocale;
    recog.continuous = true;
    recog.interimResults = true;
    recog.onresult = (event) => {
      let pending = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const chunk = (res[0] && res[0].transcript) || "";
        if (res.isFinal) s.finals = (s.finals ? s.finals + " " : "") + chunk.trim();
        else pending += chunk;
      }
      setInterim(pending.trim());
      setTranscript(s.finals);
    };
    recog.onerror = (event) => {
      setError(ERR[event.error] || "Recognition error.");
      if (["not-allowed", "service-not-allowed", "audio-capture"].includes(event.error)) {
        s.active = false;
        clearTimers();
      }
    };
    recog.onend = () => {
      if (s.stopping) {
        s.stopping = false;
        void finalize();
        return;
      }
      if (s.active) {
        // Ended unexpectedly: do NOT silently restart.
        s.active = false;
        s.terminal = true;
        clearTimers();
        setState("interrupted");
        setError("Recognition ended unexpectedly.");
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, {
          method: "POST",
        }).catch(() => {});
      }
    };
    s.recog = recog;
    s.active = true;
    setState("listening");
    try {
      recog.start();
    } catch {
      s.active = false;
      setError("Could not start the microphone.");
      return;
    }
    s.updateTimer = setInterval(() => {
      void sendSnapshot();
    }, UPDATE_INTERVAL_MS);
    s.maxTimer = setTimeout(() => stop(), MAX_SESSION_MS);
  }, [supported, receiverId, speechLocale, sendSnapshot, finalize, stop]);

  useEffect(
    () => () => {
      // Unmount cleanup: stop mic locally + best-effort notify. Never finalize,
      // never silently restart a session.
      s.active = false;
      clearTimers();
      try {
        s.recog?.abort?.();
      } catch {
        // ignore
      }
      if (s.session) {
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, {
          method: "POST",
        }).catch(() => {});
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
    setState("finalizing");
    try {
      await apiFetch(`/messages/live/${encodeURIComponent(s.session)}/retry`, {
        method: "POST",
      });
    } catch {
      // reconcile from server below
    }
    pollStatus();
  }, [pollStatus]);

  const correct = useCallback(
    async (text) => {
      if (!s.session || typeof text !== "string" || !text.trim()) return;
      setError("");
      const revision = ++s.revision;
      setState("finalizing");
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
    [pollStatus]
  );

  // Reset on conversation switch so a session never carries over to another chat.
  useEffect(() => {
    if (s.active) {
      s.active = false;
      clearTimers();
      clearPolling();
      try {
        s.recog?.abort?.();
      } catch {
        // ignore
      }
      if (s.session) {
        void apiFetch(`/messages/live/${encodeURIComponent(s.session)}/interrupt`, {
          method: "POST",
        }).catch(() => {});
      }
    }
    s.session = "";
    s.terminal = false;
    s.finalizeSent = false;
    s.done = false;
    s.canRecheck = false;
    setSessionId("");
    setInterim("");
    setTranscript("");
    setError("");
    setCanRecheck(false);
    setState("idle");
  }, [receiverId]);

  return {
    supported,
    state,
    interim,
    error,
    sessionId,
    transcript,
    localeReady,
    canRecheck,
    start,
    stop,
    interrupt,
    recheck,
    retry,
    correct,
  };
}
