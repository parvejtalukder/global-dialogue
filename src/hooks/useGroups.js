"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import apiFetch from "@/utils/apiFetch";
import { mergeTurns } from "@/lib/client/groupReducer";
import { applyJoinRequested, beginRequest, canOpenGroup, endRequest, rateLimitNotice, resolveGroupId } from "@/lib/client/groupActions";
import {
  READER_HISTORY_LIMIT,
  READER_HISTORY_MAX_PAGES,
  hasHistoryToPrepare,
  historyLanguageRequest,
  nextHistoryPage,
  normalizeLanguage,
  readerLanguageNotice,
  resolveReaderLanguage,
  shouldRequestHistory,
} from "@/lib/client/groupLanguage";
import { toSpeechLocale } from "@/lib/speech/languages";
import {
  classifySpeechError,
  detectSpeechRecognition,
  isCurrentSession,
  joinWithoutOverlap,
  trimOverlapPrefix,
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
  // Floor-gated typed messaging: an in-flight send (so the composer cannot double-submit)
  // and the turnId whose DELETE is in flight (so that bubble can show a spinner).
  const [sendingMessage, setSendingMessage] = useState(false);
  const [deletingMessageId, setDeletingMessageId] = useState("");
  // Reader language: what THIS member reads the room in. LOCKED to the saved profile
  // language (users.language) — the room offers no manual selector — and re-locked by
  // the effect below whenever the profile language changes.
  const [readerLanguage, setReaderLanguage] = useState("");
  const [languageBusy, setLanguageBusy] = useState(false);
  const [languageNotice, setLanguageNotice] = useState("");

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
  // Mirror of the reading language for stale-proof async checks, plus a run counter so a
  // superseded backfill (a newer one, or a group change) can never publish a notice or
  // clear the busy flag of a newer run.
  const readerLanguageRef = useRef("");
  const languageRunRef = useRef(0);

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
    const loaded = res.data?.turns ?? [];
    setTurns((prev) => mergeTurns(prev, loaded));
    // Returned so a caller can decide whether a backfill has anything to do BEFORE
    // spending a request on it (an empty room has no history to prepare).
    return loaded;
  }, []);

  // Reader-language preparation. There is no manual switch any more: the language IS
  // the member's profile language, so this runs on room open and whenever the profile
  // language changes. The server generates the missing translations for the newest
  // FINAL turns, then the transcript is re-fetched with a MERGE — never a replace — so
  // live `groupTurn` events that arrived meanwhile, the other languages already held in
  // state, and the reconnect cursor (derived from the newest turn) all survive. A
  // language that is already complete is a no-op, and so is a room with no finalized
  // history to prepare.
  const prepareReaderHistory = useCallback(
    async ({ groupId, language, previous, turns } = {}) => {
      const id = groupId || groupIdRef.current;
      const next = normalizeLanguage(language);
      const before = previous == null ? readerLanguageRef.current : normalizeLanguage(previous);
      // Cheapest and most decisive guard first: with no finalized turn there is nothing
      // to prepare, so no request is made and the strict `history` rate limit (5/min) is
      // left untouched for rooms that actually have history.
      if (!hasHistoryToPrepare({ turns })) {
        return { ok: true, skipped: true, generated: 0, reason: "no_history" };
      }
      if (!shouldRequestHistory({ groupId: id, language: next, previous: before })) {
        return { ok: true, skipped: true, generated: 0 };
      }
      languageRunRef.current += 1;
      const run = languageRunRef.current;
      const superseded = () => languageRunRef.current !== run || readerLanguageRef.current !== next;
      setLanguageBusy(true);
      setLanguageNotice("");
      try {
        let generated = 0;
        for (let page = 0; page < READER_HISTORY_MAX_PAGES; page += 1) {
          if (superseded()) break;
          const request = historyLanguageRequest({ groupId: id, language: next, limit: READER_HISTORY_LIMIT });
          const res = await apiFetch(request.path, { method: request.method, body: request.body });
          const made = Number(res?.data?.generated) || 0;
          generated += made;
          if (!nextHistoryPage({ generated: made, limit: READER_HISTORY_LIMIT, page })) break;
        }
        if (superseded()) return { ok: true, generated, superseded: true };
        await refreshTurns(id);
        setLanguageNotice(readerLanguageNotice({ generated, language: next }));
        return { ok: true, generated };
      } catch (err) {
        // Non-fatal by design: the member still reads the source text of turns that
        // have no translation yet, and realtime traffic is untouched.
        if (!superseded()) setLanguageNotice(err?.message || "Could not prepare translations for your language.");
        return { ok: false, error: err };
      } finally {
        if (!superseded()) setLanguageBusy(false);
      }
    },
    [refreshTurns]
  );

  // The member's reading language, derived from the DB profile on every render: with no
  // selector in the room, the profile is the only source of truth.
  const profileLanguage = resolveReaderLanguage({ profile: dbUser?.language });

  // Keep the room locked to the profile language. Re-running when the profile language
  // changes also re-prepares the open room, so a member never keeps reading turns that
  // were prepared for a language they no longer use. Nothing happens while no room is
  // open, and a resync to the language already in use — or to a room with no finalized
  // history — is skipped by the helpers above.
  useEffect(() => {
    const previous = readerLanguageRef.current;
    /* eslint-disable react-hooks/set-state-in-effect -- profile-driven resync, not a render loop */
    setReaderLanguage(profileLanguage);
    /* eslint-enable react-hooks/set-state-in-effect */
    readerLanguageRef.current = profileLanguage;
    const id = groupIdRef.current;
    if (!id) return;
    // `turnsRef` may be one commit behind, which is all this gate needs: it only decides
    // whether there is FINALIZED history to prepare (a live turn finalizes into the
    // member's language on its own).
    void prepareReaderHistory({
      groupId: id,
      language: profileLanguage,
      previous,
      turns: turnsRef.current,
    });
  }, [profileLanguage, prepareReaderHistory]);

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
      // The room reads in the member's saved profile language — the only language there
      // is now. Record it for this group and abandon any in-flight preparation for the
      // previously open one.
      const initialLanguage = resolveReaderLanguage({ profile: dbUser?.language });
      readerLanguageRef.current = initialLanguage;
      languageRunRef.current += 1;
      setReaderLanguage(initialLanguage);
      setLanguageBusy(false);
      setLanguageNotice("");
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
      // Older turns may predate this member's language, and the room no longer offers a
      // selector: prepare their missing translations automatically, ONCE the transcript
      // has loaded — an empty/fresh room must not spend the strict `history` rate limit
      // (5/min) on a request that cannot produce anything. `previous: ""` is required,
      // because the reference above already holds the same language and the no-op guard
      // would otherwise swallow this very first backfill. Non-fatal by design.
      void refreshTurns(id)
        .then((loaded) => {
          // The member may have left or switched rooms while the transcript loaded.
          if (groupIdRef.current !== id) return null;
          return prepareReaderHistory({
            groupId: id,
            language: initialLanguage,
            previous: "",
            turns: loaded,
          });
        })
        .catch(() => {});
      const canAccess = canOpenGroup({ membership: d?.group?.membership, isSystemAdmin: adminUser });
      if (canAccess) {
        socket?.emit("group:join", { groupId: id });
        if (adminUser) void reloadJoinRequests(id);
      }
    },
    [refreshDetail, refreshTurns, socket, adminUser, reloadJoinRequests, dbUser?.language, prepareReaderHistory]
  );

  const close = useCallback(() => {
    if (groupIdRef.current) socket?.emit("group:leave", { groupId: groupIdRef.current });
    // Forget the room: a later profile-language resync must NOT prepare a closed group.
    groupIdRef.current = "";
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
        // A rate-limited action must say HOW LONG to wait: a bare "slow down" leaves the
        // user clicking a control whose only possible answer is another 429.
        setError(
          rateLimitNotice({ retryAfterMs: err?.retryAfterMs, action: "group actions" })
          || err?.message
          || "Action failed."
        );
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
        // A rate-limited click is not a mystery failure: say how long to wait instead of
        // leaving the user re-clicking a button whose only possible answer is another 429.
        setRequestError(
          rateLimitNotice({ retryAfterMs: err?.retryAfterMs, action: "join attempts" })
          || err?.message
          || "Could not send the join request."
        );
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

  const raiseHand = () =>
    act(async (id) => {
      const res = await apiFetch(`/groups/${id}/hands`, { method: "POST" });
      // The server declines while this member still holds the floor. Without this the click
      // would look like it did nothing at all (no error, no hand, no queue position).
      if (res?.data?.raised === false) setError("End your turn before joining the queue again.");
      return res;
    });
  const lowerHand = () => act((id) => apiFetch(`/groups/${id}/hands`, { method: "DELETE" }));
  const grantFloor = (userId) => act((id) => apiFetch(`/groups/${id}/floor`, { method: "POST", body: JSON.stringify({ userId }) }));
  const endTurn = () => act((id) => apiFetch(`/groups/${id}/floor/end`, { method: "POST", body: JSON.stringify({ turnId: floor?.turnId }) }));
  const transferFloor = (toUserId) => act((id) => apiFetch(`/groups/${id}/floor/transfer`, { method: "POST", body: JSON.stringify({ turnId: floor?.turnId, toUserId }) }));
  const removeMember = (userId) => act((id) => apiFetch(`/groups/${id}/members/${userId}`, { method: "DELETE" }));
  const assignAdmin = (userId, on) => act((id) => apiFetch(`/groups/${id}/admins`, { method: "POST", body: JSON.stringify({ userId, on }) }));

  // Admin hand-queue overrides + the per-turn duration cap. Server-authorized
  // (group admins and system admins); `act` refreshes the room detail afterwards so
  // the queue, the cap and the countdown all reflect authoritative state.
  const removeHand = (userId) => act((id) => apiFetch(`/groups/${id}/hands/${encodeURIComponent(String(userId))}`, { method: "DELETE" }));
  const clearHands = () => act((id) => apiFetch(`/groups/${id}/hands/clear`, { method: "POST" }));
  const setTurnLimit = (turnLimitMs) => act((id) => apiFetch(`/groups/${id}/turn-limit`, { method: "POST", body: JSON.stringify({ turnLimitMs }) }));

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

  // ---- typed messages (FLOOR-GATED) -------------------------------------------
  // Both actions POST into the room's ONE timeline and merge the authoritative server
  // turn into local state: the `groupTurn` echo is usually first, and the merge is
  // idempotent, so applying both is safe. Each REJECTS on failure so a composer/editor can
  // keep the user's words instead of silently discarding them.
  const mergeTurn = (turn) => {
    if (!turn || turn.turnId == null) return null;
    setTurns((prev) => mergeTurns(prev, [turn]));
    return turn;
  };

  // Send typed text. The SERVER decides whether this member may post (floor + membership);
  // `iHoldFloor` is only what makes the composer visible.
  const sendMessage = useCallback(async (text) => {
    const id = groupIdRef.current;
    const value = String(text ?? "").trim();
    if (!id || !value || sendingMessage) return null;
    setSendingMessage(true);
    setError("");
    try {
      const res = await apiFetch(`/groups/${encodeURIComponent(id)}/messages`, {
        method: "POST",
        body: JSON.stringify({ text: value }),
      });
      return mergeTurn(res?.data?.turn);
    } catch (err) {
      setError(err?.message || "Could not send the message.");
      throw err;
    } finally {
      setSendingMessage(false);
    }
  }, [sendingMessage]);

  // Send an image (same floor rule as text). `clientId` makes a retry idempotent.
  const sendMessageImage = useCallback(async (file, clientId) => {
    const id = groupIdRef.current;
    if (!id || !file) return null;
    const form = new FormData();
    form.append("image", file);
    if (clientId) form.append("clientId", clientId);
    setError("");
    try {
      const res = await apiFetch(`/groups/${encodeURIComponent(id)}/messages/image`, {
        method: "POST",
        body: form,
      });
      return mergeTurn(res?.data?.turn);
    } catch (err) {
      setError(err?.message || "Could not send the image.");
      throw err;
    }
  }, []);

  // Edit my own TEXT message. The server re-checks authorship, the message kind and the
  // revision, so the optimistic local merge below cannot be used to forge anything.
  const editMessage = useCallback(async (turnId, text) => {
    const id = groupIdRef.current;
    const value = String(text ?? "").trim();
    if (!id || turnId == null || !value) return null;
    setError("");
    try {
      const res = await apiFetch(
        `/groups/${encodeURIComponent(id)}/messages/${encodeURIComponent(String(turnId))}`,
        { method: "PATCH", body: JSON.stringify({ text: value }) }
      );
      return mergeTurn(res?.data?.turn);
    } catch (err) {
      setError(err?.message || "Could not edit the message.");
      throw err;
    }
  }, []);

  // Delete a message: the author, or a moderator (the server decides which).
  const deleteMessage = useCallback(async (turnId) => {
    const id = groupIdRef.current;
    if (!id || turnId == null) return null;
    const key = String(turnId);
    setDeletingMessageId(key);
    setError("");
    try {
      const res = await apiFetch(
        `/groups/${encodeURIComponent(id)}/messages/${encodeURIComponent(key)}`,
        { method: "DELETE" }
      );
      return mergeTurn(res?.data?.turn);
    } catch (err) {
      setError(err?.message || "Could not delete the message.");
      throw err;
    } finally {
      setDeletingMessageId("");
    }
  }, []);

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
    const text = joinWithoutOverlap(finalsRef.current, interimRef.current);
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
      // The REQUEST carries our view of the floor (that is the CAS the server validates),
      // but the AUTHORITATIVE turn id is the one the server RETURNS: `activeTurnRef` feeds
      // every later PATCH / heartbeat / finalize / interrupt URL, and a re-granted or
      // re-created turn can carry a different id than our possibly-stale `floor` copy.
      const started = await apiFetch(`/groups/${id}/turns`, {
        method: "POST",
        body: JSON.stringify({ turnId: floor?.turnId, sessionId }),
      });
      const createdTurnId =
        started?.data?.turn?.turnId ??
        started?.data?.floor?.turnId ??
        floor?.turnId ??
        null;
      if (createdTurnId == null) {
        // Never address an UNKNOWN turn: `/turns/null` endpoints would fail and the mic
        // would record into nothing. Surface the failure instead of starting unusable.
        setError("The server did not return a turn id. Please start speaking again.");
        recordVoiceEvent("group_start_failed", "turn_id_missing", { active: false });
        return;
      }
      if (!isCurrentSession(gen, voiceGenRef.current)) {
        // Superseded during the await -> clean up, do NOT start the mic.
        await apiFetch(`/groups/${id}/turns/${createdTurnId}/interrupt`, { method: "POST" }).catch(() => {});
        return;
      }
      activeTurnRef.current = createdTurnId;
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
          const chunk = (result[0] && result[0].transcript) || "";
          if (result.isFinal) {
            // CONTENT-LEVEL guard: mobile engines re-deliver the same final under a new
            // result index or a new engine instance, so identity-keyed bookkeeping cannot
            // see it. joinWithoutOverlap drops a pure re-delivery and trims a partially
            // repeated phrase to its genuinely new words instead of appending it again.
            finalsRef.current = joinWithoutOverlap(finalsRef.current, chunk);
          } else {
            interim += chunk;
          }
        }
        // The hypothesis REPLACES the previous one and must not re-state confirmed words,
        // or the snapshot (which becomes the stored turn) would contain them twice.
        const hypothesis = trimOverlapPrefix(finalsRef.current, interim);
        interimRef.current = hypothesis;
        const cumulative = joinWithoutOverlap(finalsRef.current, hypothesis);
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
      // The guard at the top of this callback returns SILENTLY for any truthy
      // `recRef.current`, so a failed start must release the recognizer here — otherwise
      // the control stays dead for the rest of the session with no way back.
      recRef.current = null;
      // The server turn was already created: release it too, or the room keeps a speaker
      // who never recorded and the floor is held until the lease/cap expires.
      const createdTurnId = activeTurnRef.current;
      activeTurnRef.current = null;
      if (createdTurnId != null) {
        void apiFetch(`/groups/${id}/turns/${createdTurnId}/interrupt`, { method: "POST" }).catch(() => {});
      }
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
      // Best-effort resync: a transient failure must never become an unhandled rejection.
      if (sameGroup(payload)) void refreshDetail(payload.groupId).catch(() => {});
    };
    const onTurn = (turn) => {
      if (String(turn?.groupId) === groupIdRef.current) {
        setTurns((prev) => mergeTurns(prev, [turn]));
      }
    };
    const onMembership = (payload) => {
      if (!sameGroup(payload)) return;
      const selfRemoved = payload.membership === null && String(payload.userId) === currentUserId;
      if (selfRemoved) {
        // Removed from the group: stop the mic IMMEDIATELY (the server also rejects any
        // later content); never restart it.
        if (recRef.current) void stopSpeaking();
        // …and do NOT keep a stale room open: every resync from here on is a 403 for a
        // member who is gone (a system admin may still observe the group, so they stay).
        if (!adminUser) {
          close();
          void loadGroups();
          return;
        }
      }
      // Best-effort resync: a transient failure must never become an unhandled rejection.
      void refreshDetail(payload.groupId).catch(() => {});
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
      } catch (err) {
        // ONLY an authorization/membership failure means the member is gone. Closing the
        // room for a transient network/db error would destroy their view for no reason.
        if (err?.status === 403 || err?.status === 404) {
          setConnectionStatus("offline");
          setError("You are no longer a member of this group.");
          close();
          await loadGroups();
        } else {
          setConnectionStatus("reconnecting");
        }
        return;
      }
      // A transcript hiccup must not be mistaken for a membership failure.
      void refreshTurns(id).catch(() => {});
      await reloadJoinRequests();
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
  }, [socket, currentUserId, adminUser, stopSpeaking, refreshDetail, refreshTurns, close, loadGroups, reloadJoinRequests]);

  // Explicit recording heartbeat — independent of transcript changes, so brief
  // silence is never treated as a disconnect. 7s < the server's 15s lease.
  useEffect(() => {
    if (!speaking) return undefined;
    const id = groupIdRef.current;
    if (!id || activeTurnRef.current == null) return undefined;
    const send = () => {
      // The turn id and the session id are assigned TOGETHER when the server accepts the
      // turn, and the server verifies the (turn, session) PAIR. Read both at send time, so a
      // tick can never combine one turn's id with another turn's session — which the server
      // would (correctly) refuse with 403
      // "This speaking turn is no longer active."
      const turnId = activeTurnRef.current;
      const sessionId = sessionRef.current;
      if (groupIdRef.current !== id || turnId == null || !sessionId) return;
      void apiFetch(`/groups/${id}/turns/${turnId}/heartbeat`, {
        method: "POST",
        body: JSON.stringify({ sessionId }),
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
    readerLanguage,
    languageBusy,
    languageNotice,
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
    removeHand,
    clearHands,
    setTurnLimit,
    decideJoinRequest,
    createGroup,
    startSpeaking,
    stopSpeaking,
    // Typed (floor-gated) messaging.
    sendMessage,
    sendMessageImage,
    editMessage,
    deleteMessage,
    sendingMessage,
    deletingMessageId,
  };
};

export default useGroups;

