"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
import { mergeTurns } from "@/lib/client/groupReducer";
import { applyJoinRequested, beginRequest, canOpenGroup, endRequest, resolveGroupId } from "@/lib/client/groupActions";
import { toSpeechLocale } from "@/lib/speech/languages";
import {
  classifySpeechError,
  detectSpeechRecognition,
  isCurrentSession,
  FINALIZE_WATCHDOG_MS,
} from "@/lib/client/voice/recognition";
import { recordVoiceEvent, voiceDiagnosticsSnapshot } from "@/lib/client/voice/diagnostics";

const newSessionId = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `g-${Date.now()}-${Math.random().toString(36).slice(2)}`;

// Group state + actions. All authorization is enforced server-side; this hook
// only reflects it and never sends roles, receiver lists, or language lists.
const useGroups = ({ socket, dbUser, isSystemAdmin = false }) => {
  const currentUserId = String(dbUser?._id ?? "");
  // Authoritative role (from the DB profile); never a client flag.
  const adminUser = isSystemAdmin || dbUser?.role === "admin";
  const [groups, setGroups] = useState([]);
  const [groupsError, setGroupsError] = useState("");
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [turns, setTurns] = useState([]);
  const [joinRequests, setJoinRequests] = useState([]);
  const [error, setError] = useState("");
  const [requestError, setRequestError] = useState("");
  const [requestingIds, setRequestingIds] = useState([]);
  const [connectionStatus, setConnectionStatus] = useState("connecting");
  const [recovered, setRecovered] = useState(0);
  const [busy, setBusy] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [speakerStatus, setSpeakerStatus] = useState("idle"); // idle|waiting|recording|finalizing

  const groupIdRef = useRef("");
  const sessionRef = useRef("");
  const recRef = useRef(null);
  const revRef = useRef(0);
  const finalsRef = useRef("");
  const interimRef = useRef("");
  const lastSentRef = useRef("");
  const startingRef = useRef(false);
  const voiceGenRef = useRef(0);
  const voiceWatchdogRef = useRef(null);
  const turnsRef = useRef([]);
  const requestingRef = useRef([]);

  const gid = selected?._id;
  const isAdmin = detail?.group?.membership === "groupAdmin" || adminUser;
  const floor = detail?.floor || null;
  const iHoldFloor = floor?.speakerId && floor.speakerId === currentUserId;

  // List/create live under /api/groups (the API uses an OPTIONAL catch-all, so the
  // base path is handled too). Loading errors are caught here so a failed list
  // never becomes an unhandled rejection; the UI shows a visible Retry instead.
  const loadGroups = useCallback(async () => {
    setGroupsLoading(true);
    try {
      const res = await apiFetch("/groups");
      setGroups(res.data?.groups ?? res.groups ?? []);
      setGroupsError("");
      return { ok: true };
    } catch (err) {
      setGroupsError(err?.message || "Could not load groups.");
      return { ok: false, error: err };
    } finally {
      setGroupsLoading(false);
    }
  }, []);

  const refreshDetail = useCallback(async (groupId) => {
    const res = await apiFetch(`/groups/${groupId}`);
    setDetail(res.data);
    return res.data;
  }, []);

  const refreshTurns = useCallback(async (groupId) => {
    const res = await apiFetch(`/groups/${groupId}/turns`);
    setTurns((prev) => mergeTurns(prev, res.data?.turns ?? []));
  }, []);

  // Join requests are a SYSTEM-ADMIN view. Accepts an explicit group id so it can
  // run during `open` (before the selected-group state has settled).
  const reloadJoinRequests = useCallback(
    async (groupIdArg) => {
      const id = groupIdArg || gid;
      if (!id || !adminUser) return;
      const r = await apiFetch(`/groups/${id}/join-requests`).catch(() => null);
      setJoinRequests(r?.data?.requests ?? []);
    },
    [gid, adminUser]
  );

  const open = useCallback(
    async (group) => {
      setSelected(group);
      setError("");
      setDetail(null);
      setTurns([]);
      setJoinRequests([]);
      const id = group._id;
      groupIdRef.current = id;
      // The DETAIL fetch is required to render the group; only its failure is a
      // hard error. Every optional sub-resource below is independent, so a single
      // forbidden subordinate request can NEVER blank the whole screen.
      let d = null;
      try {
        d = await refreshDetail(id);
      } catch (err) {
        setError(err.message || "Could not open the group.");
        return;
      }
      void refreshTurns(id).catch(() => {});
      const canAccess = canOpenGroup({ membership: d?.group?.membership, isSystemAdmin: adminUser });
      if (canAccess) {
        socket?.emit("group:join", { groupId: id });
        if (adminUser) void reloadJoinRequests(id);
      }
    },
    [refreshDetail, refreshTurns, socket, adminUser, reloadJoinRequests]
  );

  const close = useCallback(() => {
    if (groupIdRef.current) socket?.emit("group:leave", { groupId: groupIdRef.current });
    setSelected(null);
    setDetail(null);
    setTurns([]);
  }, [socket]);

  const act = useCallback(
    async (fn, { reload = true } = {}) => {
      if (!gid) return;
      setBusy(true);
      setError("");
      try {
        await fn(gid);
        if (reload) await refreshDetail(gid);
      } catch (err) {
        setError(err.message || "Action failed.");
      } finally {
        setBusy(false);
      }
    },
    [gid, refreshDetail]
  );

  const requestJoin = useCallback(
    async (group) => {
      // The CLICKED group wins; never depend on selectedGroupId for a
      // discovery-card action.
      const id = resolveGroupId(group, gid);
      if (!id) {
        setRequestError("Open or select a group to request to join.");
        return { ok: false };
      }
      const next = beginRequest(requestingRef.current, id);
      if (!next) return { ok: false, duplicate: true }; // already in flight
      requestingRef.current = next;
      setRequestingIds(next);
      setRequestError("");
      try {
        // Existing authenticated endpoint; server-side request is idempotent.
        await apiFetch(`/groups/${id}/join-requests`, { method: "POST" });
        // Optimistic Pending + a SAFE discovery refresh. NEVER fetch member-only
        // detail/history right after requesting membership.
        setGroups((prev) => applyJoinRequested(prev, id));
        await loadGroups();
        return { ok: true };
      } catch (err) {
        setRequestError(err?.message || "Could not send the join request.");
        return { ok: false, error: err };
      } finally {
        requestingRef.current = endRequest(requestingRef.current, id);
        setRequestingIds(requestingRef.current);
      }
    },
    [gid, loadGroups]
  );

  const leave = () =>
    act(async (id) => {
      await apiFetch(`/groups/${id}/leave`, { method: "POST" });
      await loadGroups();
    });

  const raiseHand = () => act((id) => apiFetch(`/groups/${id}/hands`, { method: "POST" }));
  const lowerHand = () => act((id) => apiFetch(`/groups/${id}/hands`, { method: "DELETE" }));
  const grantFloor = (userId) => act((id) => apiFetch(`/groups/${id}/floor`, { method: "POST", body: JSON.stringify({ userId }) }));
  const endTurn = () => act((id) => apiFetch(`/groups/${id}/floor/end`, { method: "POST", body: JSON.stringify({ turnId: floor?.turnId }) }));
  const transferFloor = (toUserId) => act((id) => apiFetch(`/groups/${id}/floor/transfer`, { method: "POST", body: JSON.stringify({ turnId: floor?.turnId, toUserId }) }));
  const removeMember = (userId) => act((id) => apiFetch(`/groups/${id}/members/${userId}`, { method: "DELETE" }));
  const assignAdmin = (userId, on) => act((id) => apiFetch(`/groups/${id}/admins`, { method: "POST", body: JSON.stringify({ userId, on }) }));

  const decideJoinRequest = useCallback(
    async (requestId, approve) => {
      if (!gid) return;
      setBusy(true);
      try {
        await apiFetch(`/groups/${gid}/join-requests/${requestId}`, { method: "POST", body: JSON.stringify({ approve }) });
        await reloadJoinRequests();
        await refreshDetail(gid);
      } catch (err) {
        setError(err.message || "Could not update the request.");
      } finally {
        setBusy(false);
      }
    },
    [gid, reloadJoinRequests, refreshDetail]
  );

  // System-admin-only (enforced server-side). Shows the create controls.
  const createGroup = useCallback(
    async ({ name, description, rules }) => {
      setBusy(true);
      setError("");
      try {
        const res = await apiFetch("/groups", {
          method: "POST",
          body: JSON.stringify({ name, description, rules }),
        });
        await loadGroups();
        return res.data;
      } catch (err) {
        setError(err.message || "Could not create the group.");
        throw err;
      } finally {
        setBusy(false);
      }
    },
    [loadGroups]
  );

  // ---- speaking (voice → translated text), explicit start/stop only ----
  const activeTurnRef = useRef(null);

  const sendSnapshot = useCallback(async (text, gen) => {
    const id = groupIdRef.current;
    const turnId = activeTurnRef.current;
    if (!id || turnId == null) return;
    // Never send from a superseded/revoked session.
    if (gen != null && !isCurrentSession(gen, voiceGenRef.current)) return;
    revRef.current += 1;
    await apiFetch(`/groups/${id}/turns/${turnId}`, {
      method: "PATCH",
      body: JSON.stringify({ sessionId: sessionRef.current, revision: revRef.current, originalText: text }),
    }).catch(() => {});
  }, []);

  // Stop drains finals, finalizes with a BOUNDED await, and ALWAYS returns the
  // control to a usable state (never stuck in "finalizing").
  const stopSpeaking = useCallback(async () => {
    voiceGenRef.current += 1; // invalidate any in-flight recognition callbacks
    if (voiceWatchdogRef.current) {
      clearTimeout(voiceWatchdogRef.current);
      voiceWatchdogRef.current = null;
    }
    const rec = recRef.current;
    recRef.current = null;
    if (rec) {
      try {
        rec.onresult = null;
        rec.onend = null;
        rec.stop();
      } catch {
        /* ignore */
      }
    }
    const id = groupIdRef.current;
    const turnId = activeTurnRef.current;
    const text = (finalsRef.current + interimRef.current).trim();
    const sessionId = sessionRef.current;
    setSpeaking(false);
    setSpeakerStatus("finalizing");
    activeTurnRef.current = null;
    recordVoiceEvent("group_stop", null, { active: false, stopped: true });
    if (id && turnId != null) {
      revRef.current += 1;
      const body = JSON.stringify({ sessionId, revision: revRef.current, originalText: text });
      // Bounded: never block the UI forever if the network stalls.
      await Promise.race([
        apiFetch(`/groups/${id}/turns/${turnId}/finalize`, { method: "POST", body }).catch((err) => {
          setError(err.message || "Could not finalize the turn.");
        }),
        new Promise((resolve) => setTimeout(resolve, FINALIZE_WATCHDOG_MS)),
      ]);
    }
    setSpeakerStatus("idle");
  }, []);

  const startSpeaking = useCallback(async () => {
    const id = groupIdRef.current;
    if (!id || !iHoldFloor || startingRef.current || recRef.current) return;
    const Ctor = detectSpeechRecognition();
    if (!Ctor) {
      setError("Speech recognition isn't available in this browser. You can still type.");
      return;
    }
    if (!dbUser?.language) {
      setError("Set your language in your profile before speaking.");
      return;
    }
    startingRef.current = true;
    voiceGenRef.current += 1;
    const gen = voiceGenRef.current;
    const sessionId = newSessionId();
    sessionRef.current = sessionId;
    try {
      // Explicit "start recording": the server creates the turn ONLY for the
      // member who actually holds the floor (server-authoritative; single speaker).
      await apiFetch(`/groups/${id}/turns`, {
        method: "POST",
        body: JSON.stringify({ turnId: floor?.turnId, sessionId }),
      });
      if (!isCurrentSession(gen, voiceGenRef.current)) {
        // Superseded during the await -> clean up, do NOT start the mic.
        await apiFetch(`/groups/${id}/turns/${floor?.turnId}/interrupt`, { method: "POST" }).catch(() => {});
        return;
      }
      activeTurnRef.current = floor?.turnId;
      revRef.current = 0;
      finalsRef.current = "";
      interimRef.current = "";
      lastSentRef.current = "";
      setSpeakerStatus("recording");
      setSpeaking(true);
      recordVoiceEvent("group_listening", null, { active: true });

      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      // Recognition language comes from the sender's SAVED PROFILE (no dropdown).
      rec.lang = toSpeechLocale(dbUser.language) || dbUser.language;
      rec.onresult = (event) => {
        if (!isCurrentSession(gen, voiceGenRef.current)) return; // stale callback
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          if (result.isFinal) {
            const chunk = (result[0] && result[0].transcript) || "";
            if (chunk.trim()) finalsRef.current += `${chunk} `;
          } else {
            interim += (result[0] && result[0].transcript) || "";
          }
        }
        interimRef.current = interim;
        const cumulative = `${finalsRef.current}${interim}`.trim();
        if (cumulative && cumulative !== lastSentRef.current) {
          lastSentRef.current = cumulative;
          void sendSnapshot(cumulative, gen);
        }
      };
      rec.onerror = (event) => {
        if (!isCurrentSession(gen, voiceGenRef.current)) return;
        const info = classifySpeechError(event?.error);
        setError(info.message);
        recordVoiceEvent("group_error", info.code, { active: false });
        if (info.terminal) void stopSpeaking();
      };
      rec.onend = () => {
        if (!isCurrentSession(gen, voiceGenRef.current)) return;
        if (recRef.current) void stopSpeaking();
      };
      recRef.current = rec;
      rec.start();
    } catch (err) {
      setError(err.message || "Could not start speaking.");
      setSpeaking(false);
      setSpeakerStatus("idle");
      recordVoiceEvent("group_start_failed", "start_failed", { active: false });
    } finally {
      startingRef.current = false;
    }
  }, [iHoldFloor, floor, dbUser, sendSnapshot, stopSpeaking]);


  // Keep a cursor ref of the newest turnId for bounded reconnect catch-up.
  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  // ---- realtime (isolated from direct-message events) ----
  useEffect(() => {
    if (!socket) return undefined;
    const sameGroup = (payload) => String(payload?.groupId) === groupIdRef.current;
    const onFloor = (payload) => {
      if (!sameGroup(payload)) return;
      setDetail((d) => (d ? { ...d, floor: payload.floor } : d));
      // If we were recording and no longer hold the turn, stop locally NOW.
      if (payload.floor?.speakerId !== currentUserId && recRef.current) void stopSpeaking();
    };
    const onHands = (payload) => {
      if (sameGroup(payload)) void refreshDetail(payload.groupId);
    };
    const onTurn = (turn) => {
      if (String(turn?.groupId) === groupIdRef.current) {
        setTurns((prev) => mergeTurns(prev, [turn]));
      }
    };
    const onMembership = (payload) => {
      if (!sameGroup(payload)) return;
      // Removed from the group: stop the mic IMMEDIATELY (the server also rejects
      // any later content); never restart it.
      if (payload.membership === null && String(payload.userId) === currentUserId && recRef.current) {
        void stopSpeaking();
      }
      void refreshDetail(payload.groupId);
      void loadGroups();
    };
    const onJoinRequest = () => {
      void reloadJoinRequests();
    };
    // Reconnect: reauthorize + resubscribe the open group, recover state, and
    // handle a removal that happened while disconnected. The mic is NEVER
    // restarted automatically.
    const onConnect = async () => {
      setConnectionStatus("connected");
      const id = groupIdRef.current;
      if (!id) return;
      socket.emit("group:join", { groupId: id });
      try {
        await refreshDetail(id);
        await refreshTurns(id);
        await reloadJoinRequests();
      } catch {
        setConnectionStatus("offline");
        setError("You are no longer a member of this group.");
        close();
        await loadGroups();
        return;
      }
      // BOUNDED missed-update recovery: cursor = (updatedAt, id) of the newest turn
      // we know, so UPDATES to existing turns are recovered too (a turn can gain a
      // translation without its turnId changing). Paginated, hard-capped.
      try {
        let cursor = null;
        for (const t of turnsRef.current) {
          const u = t?.updatedAt || t?.createdAt;
          if (!u) continue;
          if (!cursor || new Date(u).getTime() > new Date(cursor.updatedAt).getTime()) {
            cursor = { updatedAt: u, id: t?._id };
          }
        }
        let recoveredCount = 0;
        for (let page = 0; page < 5; page += 1) {
          const qs = new URLSearchParams({ limit: "50" });
          if (cursor?.updatedAt) {
            qs.set("sinceUpdatedAt", new Date(cursor.updatedAt).toISOString());
            qs.set("sinceId", String(cursor.id ?? ""));
          }
          const res = await apiFetch(`/groups/${id}/updates?${qs.toString()}`);
          const missed = res?.data?.turns ?? [];
          if (missed.length) {
            setTurns((prev) => mergeTurns(prev, missed));
            recoveredCount += missed.length;
          }
          if (!res?.data?.hasMore || !res?.data?.nextCursor) break;
          cursor = res.data.nextCursor;
        }
        if (recoveredCount) setRecovered(recoveredCount);
      } catch {
        // best-effort: the state refresh above already applied
      }
    };
    const onDisconnect = () => setConnectionStatus("reconnecting");
    const onConnectError = () => setConnectionStatus("offline");
    socket.on("connect", onConnect);
    socket.on("disconnect", onDisconnect);
    socket.on("connect_error", onConnectError);
    socket.on("groupFloor", onFloor);
    socket.on("groupHands", onHands);
    socket.on("groupTurn", onTurn);
    socket.on("groupMembership", onMembership);
    socket.on("groupJoinRequest", onJoinRequest);
    return () => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
      socket.off("groupFloor", onFloor);
      socket.off("groupHands", onHands);
      socket.off("groupTurn", onTurn);
      socket.off("groupMembership", onMembership);
      socket.off("groupJoinRequest", onJoinRequest);
    };
  }, [socket, currentUserId, stopSpeaking, refreshDetail, refreshTurns, close, loadGroups, reloadJoinRequests]);

  // Explicit recording heartbeat — independent of transcript changes, so brief
  // silence is never treated as a disconnect. 7s < the server's 15s lease.
  useEffect(() => {
    if (!speaking) return undefined;
    const id = groupIdRef.current;
    const turnId = activeTurnRef.current;
    if (!id || turnId == null) return undefined;
    const send = () => {
      void apiFetch(`/groups/${id}/turns/${turnId}/heartbeat`, {
        method: "POST",
        body: JSON.stringify({ sessionId: sessionRef.current }),
      }).catch(() => {});
    };
    const timer = setInterval(send, 7000);
    return () => clearInterval(timer);
  }, [speaking]);

  const effectiveSpeakerStatus =
    speaking || speakerStatus === "recording"
      ? "recording"
      : speakerStatus === "finalizing"
      ? "finalizing"
      : iHoldFloor && floor?.state === "granted"
      ? "waiting"
      : "idle";

  return {
    groups,
    groupsError,
    groupsLoading,
    selected,
    detail,
    turns,
    joinRequests,
    error,
    requestError,
    requestingIds,
    busy,
    speaking,
    isAdmin,
    isSystemAdmin: adminUser,
    floor,
    iHoldFloor,
    currentUserId,
    speakerStatus: effectiveSpeakerStatus,
    connectionStatus,
    recovered,
    voiceDiagnostics: voiceDiagnosticsSnapshot(),
    open,
    close,
    loadGroups,
    requestJoin,
    leave,
    raiseHand,
    lowerHand,
    grantFloor,
    endTurn,
    transferFloor,
    removeMember,
    assignAdmin,
    decideJoinRequest,
    createGroup,
    startSpeaking,
    stopSpeaking,
  };
};

export default useGroups;

