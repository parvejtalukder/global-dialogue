"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
import { mergeTurns } from "@/lib/client/groupReducer";
import { toSpeechLocale } from "@/lib/speech/languages";

const recognitionCtor = () =>
  typeof window !== "undefined"
    ? window.SpeechRecognition || window.webkitSpeechRecognition
    : null;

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

  const open = useCallback(
    async (group) => {
      setSelected(group);
      setError("");
      setDetail(null);
      setTurns([]);
      setJoinRequests([]);
      const id = group._id;
      groupIdRef.current = id;
      try {
        const d = await refreshDetail(id);
        await refreshTurns(id);
        if (d?.group?.membership || adminUser) {
          socket?.emit("group:join", { groupId: id });
          if (adminUser) {
            const r = await apiFetch(`/groups/${id}/join-requests`).catch(() => null);
            setJoinRequests(r?.data?.requests ?? []);
          }
        }
      } catch (err) {
        setError(err.message || "Could not open the group.");
      }
    },
    [refreshDetail, refreshTurns, socket, adminUser]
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

  const requestJoin = () =>
    act(async (id) => {
      await apiFetch(`/groups/${id}/join-requests`, { method: "POST" });
      await loadGroups();
    }, { reload: true });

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

  const reloadJoinRequests = useCallback(async () => {
    if (!gid || !adminUser) return;
    const r = await apiFetch(`/groups/${gid}/join-requests`).catch(() => null);
    setJoinRequests(r?.data?.requests ?? []);
  }, [gid, adminUser]);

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

  const sendSnapshot = useCallback(async (text) => {
    const id = groupIdRef.current;
    const turnId = activeTurnRef.current;
    if (!id || turnId == null) return;
    revRef.current += 1;
    await apiFetch(`/groups/${id}/turns/${turnId}`, {
      method: "PATCH",
      body: JSON.stringify({ sessionId: sessionRef.current, revision: revRef.current, originalText: text }),
    }).catch(() => {});
  }, []);

  const stopSpeaking = useCallback(async () => {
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
    setSpeaking(false);
    setSpeakerStatus("finalizing");
    if (id && turnId != null) {
      revRef.current += 1;
      await apiFetch(`/groups/${id}/turns/${turnId}/finalize`, {
        method: "POST",
        body: JSON.stringify({ sessionId: sessionRef.current, revision: revRef.current, originalText: text }),
      }).catch((err) => setError(err.message || "Could not finalize the turn."));
    }
    activeTurnRef.current = null;
    setSpeakerStatus("idle");
  }, []);

  const startSpeaking = useCallback(async () => {
    const id = groupIdRef.current;
    const Ctor = recognitionCtor();
    if (!id || !iHoldFloor || startingRef.current || recRef.current) return;
    if (!Ctor) {
      setError("Speech recognition isn't available in this browser.");
      return;
    }
    if (!dbUser?.language) {
      setError("Set your language in your profile before speaking.");
      return;
    }
    startingRef.current = true;
    const sessionId = newSessionId();
    sessionRef.current = sessionId;
    try {
      // The server creates the turn only for the member who actually holds the
      // floor; this is the explicit "start recording" action.
      await apiFetch(`/groups/${id}/turns`, {
        method: "POST",
        body: JSON.stringify({ turnId: floor?.turnId, sessionId }),
      });
      activeTurnRef.current = floor?.turnId;
      revRef.current = 0;
      finalsRef.current = "";
      interimRef.current = "";
      lastSentRef.current = "";
      setSpeakerStatus("recording");
      setSpeaking(true);

      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = toSpeechLocale(dbUser.language) || dbUser.language;
      rec.onresult = (event) => {
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const result = event.results[i];
          if (result.isFinal) finalsRef.current += `${result[0].transcript} `;
          else interim += result[0].transcript;
        }
        interimRef.current = interim;
        const cumulative = `${finalsRef.current}${interim}`.trim();
        if (cumulative && cumulative !== lastSentRef.current) {
          lastSentRef.current = cumulative;
          void sendSnapshot(cumulative);
        }
      };
      rec.onerror = () => {};
      rec.onend = () => {
        if (recRef.current) void stopSpeaking();
      };
      recRef.current = rec;
      rec.start();
    } catch (err) {
      setError(err.message || "Could not start speaking.");
      setSpeaking(false);
      setSpeakerStatus("idle");
    } finally {
      startingRef.current = false;
    }
  }, [iHoldFloor, floor, dbUser, sendSnapshot, stopSpeaking]);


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
      if (sameGroup(payload)) {
        void refreshDetail(payload.groupId);
        void loadGroups();
      }
    };
    const onJoinRequest = () => {
      void reloadJoinRequests();
    };
    // Reconnect: reauthorize + resubscribe the open group, recover state, and
    // handle a removal that happened while disconnected. The mic is NEVER
    // restarted automatically.
    const onConnect = async () => {
      const id = groupIdRef.current;
      if (!id) return;
      socket.emit("group:join", { groupId: id });
      try {
        await refreshDetail(id);
        await refreshTurns(id);
        await reloadJoinRequests();
      } catch {
        setError("You are no longer a member of this group.");
        close();
        await loadGroups();
      }
    };
    socket.on("connect", onConnect);
    socket.on("groupFloor", onFloor);
    socket.on("groupHands", onHands);
    socket.on("groupTurn", onTurn);
    socket.on("groupMembership", onMembership);
    socket.on("groupJoinRequest", onJoinRequest);
    return () => {
      socket.off("connect", onConnect);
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
    busy,
    speaking,
    isAdmin,
    isSystemAdmin: adminUser,
    floor,
    iHoldFloor,
    currentUserId,
    speakerStatus: effectiveSpeakerStatus,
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

