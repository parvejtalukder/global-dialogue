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
import { AUTO_FINALIZE_SILENCE_MS, speakerLiveCaptionTurn } from "@/lib/client/meeting";
import {
  isCurrentSession,
  joinWithoutOverlap,
  shouldStopForVisibility,
  trimOverlapPrefix,
  FINALIZE_WATCHDOG_MS,
} from "@/lib/client/voice/recognition";
import {
  createBrowserSttSession,
  isBrowserSttAvailable,
  speechUnavailableMessage,
} from "@/lib/client/voice/sttAdapter";
import { recordVoiceEvent, voiceDiagnosticsSnapshot } from "@/lib/client/voice/diagnostics";

const SNAPSHOT_DEBOUNCE_MS = 250;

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
  // "Mute all guests" is broadcast by the host: this monotonically increasing stamp is what the
  // meeting panel watches to close the local microphone (a counter, not a timestamp, so two
  // actions in the same millisecond are still distinguishable).
  const [muteAllAt, setMuteAllAt] = useState(0);
  const [allowMicsAt, setAllowMicsAt] = useState(0);
  // Live meeting snapshot (idle|live|ended + who is in the room) for meetingEnabled groups.
  const [meetingInfo, setMeetingInfo] = useState(null);

  const groupIdRef = useRef("");
  const sessionRef = useRef("");
  const recRef = useRef(null);
  const revRef = useRef(0);
  const finalsRef = useRef("");
  const interimRef = useRef("");
  const lastSentRef = useRef("");
  const localCaptionRevRef = useRef(0);
  const startingRef = useRef(false);
  const voiceGenRef = useRef(0);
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
  // The room's mode. `true` (default) = Live Show: transcription + translation run. `false` =
  // pre-show lobby: a plain call, with zero provider cost.
  const officialMode = detail?.group?.officialMode !== false;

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
      // The request now does TWO things server-side: it records this member's language FOR THIS
      // ROOM (`group_members.historyLanguage`, which is what makes future turns translate into
      // it) and it backfills older final turns. So it must be sent even when the room has no
      // finalized history yet - only a resync to the language already in use is skipped.
      if (!shouldRequestHistory({ groupId: id, language: next, previous: before })) {
        return { ok: true, skipped: true, generated: 0 };
      }
      // With no finalized turn there is nothing to back-fill, so ONE call is enough (it only
      // records the preference) and no page loop is entered.
      const hasHistory = hasHistoryToPrepare({ turns });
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
          if (!hasHistory) break;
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
      groupIdRef.current = String(id ?? "");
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
      // Load meeting snapshot best-effort when this group supports meetings so members see
      // whether a Virtual Show is currently live before joining.
      setMeetingInfo(null);
      if (d?.group?.meetingEnabled) {
        void apiFetch(`/groups/${id}/meeting`)
          .then((res) => {
            if (groupIdRef.current === id && res?.data) setMeetingInfo(res.data);
          })
          .catch(() => {});
      }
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
    setMeetingInfo(null);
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

  // ---- SHOW CONTROLS (moderator) ------------------------------------------------------
  // Official mode is PERSISTED on the group and broadcast over Socket.IO; the server also
  // reconciles the SFU. Both actions are re-authorized server-side on every call.
  const setOfficialMode = (officialMode) =>
    act((id) =>
      apiFetch(`/groups/${id}/meeting/official`, {
        method: "POST",
        body: JSON.stringify({ officialMode: officialMode === true }),
      })
    );
  // One tap: revoke every guest microphone at the SFU and broadcast `groupMuteAll`.
  const muteAllGuests = () => act((id) => apiFetch(`/groups/${id}/meeting/mute-all`, { method: "POST" }));
  // One tap: restore guest microphone permissions at the SFU and broadcast `groupAllowMics`.
  const allowGuestMics = () => act((id) => apiFetch(`/groups/${id}/meeting/allow-mics`, { method: "POST" }));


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

  // ---- speaking (voice → translated text): CONCURRENT, speaker-scoped turns ------------
  //
  // A Live Show has no rigid floor hand-off: any member may unmute, and every unmuted speaker
  // owns a TURN OF THEIR OWN on the server (`speakerId`-scoped). This hook therefore:
  //   - opens a fresh turn whenever transcription starts,
  //   - auto-finalizes it after ~5s of silence and opens the next one (no "Done" tap),
  //   - auto-RESTARTS the browser recognizer when the engine ends an utterance, and
  //   - never stops because somebody ELSE started speaking.
  const activeTurnRef = useRef(null);
  const listeningRef = useRef(false);
  const silenceTimerRef = useRef(null);
  const restartTimerRef = useRef(null);
  const snapshotTimerRef = useRef(null);
  const pendingSnapshotRef = useRef(null);

  const clearVoiceTimers = useCallback(() => {
    if (silenceTimerRef.current) {
      clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = null;
    }
    if (restartTimerRef.current) {
      clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    if (snapshotTimerRef.current) {
      clearTimeout(snapshotTimerRef.current);
      snapshotTimerRef.current = null;
    }
    pendingSnapshotRef.current = null;
  }, []);

  // CaptionBoard only renders `turns`. Put the speaker's recognized words there on
  // this client immediately so the person talking — including an admin — sees their
  // own live caption even before PATCH/`groupTurn`/poll lands.
  const mergeSpeakerCaption = useCallback((text) => {
    const turnId = activeTurnRef.current;
    const groupId = groupIdRef.current;
    const originalText = String(text ?? "").trim();
    if (turnId == null || !groupId || !originalText) return;
    localCaptionRevRef.current += 1;
    setTurns((prev) =>
      mergeTurns(prev, [
        speakerLiveCaptionTurn({
          groupId,
          turnId,
          speakerId: String(dbUser?._id ?? ""),
          speakerLanguage: normalizeLanguage(dbUser?.language) || null,
          originalText,
          revision: localCaptionRevRef.current,
        }),
      ])
    );
  }, [dbUser]);

  const flushSnapshot = useCallback(async () => {
    const pending = pendingSnapshotRef.current;
    pendingSnapshotRef.current = null;
    if (snapshotTimerRef.current) {
      clearTimeout(snapshotTimerRef.current);
      snapshotTimerRef.current = null;
    }
    if (!pending) return;
    const { text, gen } = pending;
    const id = groupIdRef.current;
    const turnId = activeTurnRef.current;
    if (!id || turnId == null) return;
    // Never send from a superseded/revoked session.
    if (gen != null && !isCurrentSession(gen, voiceGenRef.current)) return;
    revRef.current += 1;
    try {
      const res = await apiFetch(`/groups/${id}/turns/${turnId}`, {
        method: "PATCH",
        body: JSON.stringify({ sessionId: sessionRef.current, revision: revRef.current, originalText: text }),
      });
      // CaptionBoard reads `turns`. Socket `groupTurn` is the fan-out path; the PATCH
      // body is the speaker's own authoritative snapshot and must land locally even
      // when realtime is unavailable.
      if (res?.data?.turn) setTurns((prev) => mergeTurns(prev, [res.data.turn]));
    } catch {
      /* live captions are best-effort on a dropped snapshot */
    }
  }, []);

  const sendSnapshot = useCallback((text, gen) => {
    pendingSnapshotRef.current = { text, gen };
    if (snapshotTimerRef.current) clearTimeout(snapshotTimerRef.current);
    snapshotTimerRef.current = setTimeout(() => {
      snapshotTimerRef.current = null;
      void flushSnapshot();
    }, SNAPSHOT_DEBOUNCE_MS);
  }, [flushSnapshot]);

  // STOP = close the turn (bounded), stop the recognizer and stop auto-restarting it.
  const stopSpeaking = useCallback(async () => {
    listeningRef.current = false;
    await flushSnapshot();
    voiceGenRef.current += 1; // invalidate any in-flight recognition callbacks
    clearVoiceTimers();
    const rec = recRef.current;
    recRef.current = null;
    if (rec) {
      try {
        rec.onresult = null;
        rec.onend = null;
        rec.onerror = null;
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
    finalsRef.current = "";
    interimRef.current = "";
    lastSentRef.current = "";
    recordVoiceEvent("group_stop", null, { active: false, stopped: true });
    if (id && turnId != null) {
      revRef.current += 1;
      const body = JSON.stringify({ sessionId, revision: revRef.current, originalText: text });
      // Bounded: never block the UI forever if the network stalls.
      await Promise.race([
        apiFetch(`/groups/${id}/turns/${turnId}/finalize`, { method: "POST", body })
          .then((res) => {
            if (res?.data?.turn) setTurns((prev) => mergeTurns(prev, [res.data.turn]));
          })
          .catch((err) => {
            setError(err.message || "Could not finalize the turn.");
          }),
        new Promise((resolve) => setTimeout(resolve, FINALIZE_WATCHDOG_MS)),
      ]);
    }
    setSpeakerStatus("idle");
  }, [clearVoiceTimers, flushSnapshot]);

  const startSpeaking = useCallback(async () => {
    const id = groupIdRef.current;
    if (!id || startingRef.current || recRef.current) return;
    // PRE-SHOW LOBBY: audio only. No speech recognition, no voice turn, no translation cost.
    if (detail?.group?.officialMode === false) {
      setError("Translation is off in the pre-show lobby. The host can switch Live Show on.");
      return;
    }
    if (!isBrowserSttAvailable()) {
      setError(speechUnavailableMessage());
      return;
    }
    if (!dbUser?.language) {
      setError("Set your language in your profile before speaking.");
      return;
    }
    startingRef.current = true;
    voiceGenRef.current += 1;
    const gen = voiceGenRef.current;
    listeningRef.current = true;
    setError("");

    let engine = null;
    // Only the FIRST turn may adopt the moderator's floor turn id; later segments of the same
    // speaking session are always fresh speaker-scoped turns (reopening a finalized floor turn
    // would resurrect it).
    let firstTurn = true;

    const resetBuffers = () => {
      revRef.current = 0;
      localCaptionRevRef.current = 0;
      finalsRef.current = "";
      interimRef.current = "";
      lastSentRef.current = "";
    };

    // Open a SPEAKER-SCOPED turn. The server allocates the id (concurrent speakers do not share
    // the floor); the returned id is authoritative for every later PATCH/heartbeat/finalize.
    const openTurn = async () => {
      const sessionId = newSessionId();
      sessionRef.current = sessionId;
      const floorTurnId = firstTurn && iHoldFloor ? floor?.turnId : null;
      firstTurn = false;
      const started = await apiFetch(`/groups/${id}/turns`, {
        method: "POST",
        body: JSON.stringify({ turnId: floorTurnId, sessionId }),
      });
      const createdTurnId = started?.data?.turn?.turnId ?? started?.data?.floor?.turnId ?? null;
      if (createdTurnId == null) {
        const missing = new Error("The server did not return a turn id. Please unmute and try again.");
        missing.code = "turn_id_missing";
        throw missing;
      }
      resetBuffers();
      activeTurnRef.current = createdTurnId;
      if (started?.data?.turn) setTurns((prev) => mergeTurns(prev, [started.data.turn]));
      setSpeakerStatus("recording");
      setSpeaking(true);
    };

    // Close the OPEN turn (the server's finalize is idempotent, so a race is harmless).
    const finalizeActive = async () => {
      const turnId = activeTurnRef.current;
      const sessionId = sessionRef.current;
      const text = joinWithoutOverlap(finalsRef.current, interimRef.current);
      activeTurnRef.current = null;
      if (turnId == null) return;
      revRef.current += 1;
      await apiFetch(`/groups/${id}/turns/${turnId}/finalize`, {
        method: "POST",
        body: JSON.stringify({ sessionId, revision: revRef.current, originalText: text }),
      })
        .then((res) => {
          if (res?.data?.turn) setTurns((prev) => mergeTurns(prev, [res.data.turn]));
        })
        .catch(() => {});
      resetBuffers();
    };

    // AUTO-FINALIZE: ~5s without a recognized word closes the turn (nobody taps "Done").
    const armSilence = () => {
      if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
      silenceTimerRef.current = setTimeout(() => {
        silenceTimerRef.current = null;
        void rotate();
      }, AUTO_FINALIZE_SILENCE_MS);
    };

    // Rotation keeps the SHOW flowing: close the silent turn, then open the next one while the
    // same recognizer keeps running (no gap, no second permission prompt).
    const rotate = async () => {
      if (!isCurrentSession(gen, voiceGenRef.current) || !listeningRef.current) return;
      if (activeTurnRef.current == null) return;
      await flushSnapshot();
      await finalizeActive();
      if (!isCurrentSession(gen, voiceGenRef.current) || !listeningRef.current) return;
      try {
        await openTurn();
        // The browser engine often ENDS itself on silence; make sure a fresh recognizer is
        // running for the new turn so the microphone is never live without captions.
        if (!recRef.current && listeningRef.current) startEngine();
        armSilence();
      } catch (err) {
        setError(err?.message || "Could not continue transcription.");
        void stopSpeaking();
      }
    };

    const startEngine = () => {
      if (!isCurrentSession(gen, voiceGenRef.current) || !listeningRef.current) return;
      // Recognition language comes from the sender's SAVED PROFILE (no dropdown).
      const rec = createBrowserSttSession({
        language: toSpeechLocale(dbUser.language) || dbUser.language,
        onResult: (event) => {
          if (!isCurrentSession(gen, voiceGenRef.current)) return; // stale callback
          armSilence(); // any recognized word postpones the automatic finalize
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
            mergeSpeakerCaption(cumulative);
            void sendSnapshot(cumulative, gen);
          }
        },
        onError: (info) => {
          if (!isCurrentSession(gen, voiceGenRef.current)) return;
          // A silent open microphone legitimately reports `no-speech`; the auto-finalize timer
          // already handles silence, so this must not tear the show down.
          if (info?.code === "no-speech") return;
          setError(info?.message || "Recognition error.");
          recordVoiceEvent("group_error", info?.code, { active: false });
          if (info?.terminal) void stopSpeaking();
        },
        onEnd: () => {
          if (!isCurrentSession(gen, voiceGenRef.current)) return;
          recRef.current = null;
          if (!listeningRef.current) return;
          // AUTO-RESTART ON UTTERANCE END: mobile engines end the session at every pause. A short
          // delay avoids the engine's own "already started" race; the turn and its buffers stay.
          restartTimerRef.current = setTimeout(() => {
            restartTimerRef.current = null;
            if (isCurrentSession(gen, voiceGenRef.current) && listeningRef.current && !recRef.current) {
              engine?.();
            }
          }, 250);
        },
      });
      if (!rec) {
        setError(speechUnavailableMessage());
        void stopSpeaking();
        return;
      }
      recRef.current = rec;
      try {
        rec.start();
      } catch {
        recRef.current = null;
        restartTimerRef.current = setTimeout(() => {
          restartTimerRef.current = null;
          if (isCurrentSession(gen, voiceGenRef.current) && listeningRef.current && !recRef.current) {
            engine?.();
          }
        }, 400);
      }
    };
    engine = startEngine;

    try {
      await openTurn();
      if (!isCurrentSession(gen, voiceGenRef.current) || !listeningRef.current) {
        await finalizeActive();
        return;
      }
      recordVoiceEvent("group_listening", null, { active: true });
      startEngine();
      armSilence();
    } catch (err) {
      setError(err.message || "Could not start the microphone.");
      setSpeaking(false);
      setSpeakerStatus("idle");
      listeningRef.current = false;
      recordVoiceEvent("group_start_failed", err?.code || "start_failed", { active: false });
      // The guard at the top of this callback returns SILENTLY for any truthy
      // `recRef.current`, so a failed start must release the recognizer here — otherwise
      // the control stays dead for the rest of the session with no way back.
      recRef.current = null;
      // The server turn was already created: release it too.
      const createdTurnId = activeTurnRef.current;
      activeTurnRef.current = null;
      if (createdTurnId != null) {
        void apiFetch(`/groups/${id}/turns/${createdTurnId}/interrupt`, { method: "POST" }).catch(() => {});
      }
    } finally {
      startingRef.current = false;
    }
  }, [detail, iHoldFloor, floor, dbUser, mergeSpeakerCaption, sendSnapshot, stopSpeaking, flushSnapshot]);

  // Backgrounding / phone lock: never leave a live caption session running when the tab is
  // hidden, matching the DM voice behaviour.
  useEffect(() => {
    const onVisibility = () => {
      if (shouldStopForVisibility(document.visibilityState, listeningRef.current)) {
        void stopSpeaking();
      }
    };
    const onPageHide = () => {
      if (listeningRef.current) void stopSpeaking();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [stopSpeaking]);


  // Keep a cursor ref of the newest turnId for bounded reconnect catch-up.
  useEffect(() => {
    turnsRef.current = turns;
  }, [turns]);

  // ---- realtime (isolated from direct-message events) ----
  useEffect(() => {
    if (!socket) return undefined;
    const sameGroup = (payload) => String(payload?.groupId) === String(groupIdRef.current);
    const onFloor = (payload) => {
      if (!sameGroup(payload)) return;
      setDetail((d) => (d ? { ...d, floor: payload.floor ?? d.floor } : d));
      // CONCURRENT SPEAKERS: a floor change is NOT a reason to stop an ordinary speaker. The
      // only case that closes transcription here is an explicit switch to the pre-show lobby.
      if (payload?.officialMode === false && recRef.current) void stopSpeaking();
    };
    // The room mode changed (admin toggle). Merge ONLY the mode (a broadcast `publicGroup` does
    // not carry this viewer's membership, so spreading it would erase `membership`/admin rights)
    // and stop transcription when the show is switched off into a lobby.
    const onOfficial = (payload) => {
      if (!sameGroup(payload)) return;
      setDetail((d) =>
        d
          ? {
              ...d,
              group: { ...d.group, officialMode: payload.officialMode === true },
              floor: payload.floor ?? d.floor,
            }
          : d
      );
      if (payload.officialMode !== true && recRef.current) void stopSpeaking();
    };
    // "Mute all guests": the HOST is excluded server-side, but the broadcast reaches everyone.
    // A guest closes the browser recognizer (a live turn cannot continue without a microphone)
    // and the meeting panel force-mutes the LiveKit track via `muteAllAt`.
    const onMuteAll = (payload) => {
      if (!sameGroup(payload)) return;
      setMuteAllAt((value) => value + 1);
      const byMe = String(payload?.by ?? "") === currentUserId;
      // Admins keep their own live turn: mute-all is a guest control, and the panel
      // already skips force-muting an admin microphone.
      if (!byMe && !adminUser && recRef.current) void stopSpeaking();
    };
    const onAllowMics = (payload) => {
      if (!sameGroup(payload)) return;
      setAllowMicsAt((value) => value + 1);
    };
    const onMeeting = (payload) => {
      if (!sameGroup(payload)) return;
      const nextStatus = payload?.status || "idle";
      setMeetingInfo((prev) => ({
        ...(prev || {}),
        groupId: String(payload.groupId),
        status: nextStatus,
        roomName: payload.roomName || prev?.roomName || "",
        startedAt: payload.startedAt || prev?.startedAt || null,
        participants: nextStatus === "ended" ? [] : prev?.participants || [],
      }));
      if (nextStatus === "live" && payload?.groupId) {
        void apiFetch(`/groups/${payload.groupId}/meeting`)
          .then((res) => {
            if (groupIdRef.current === String(payload.groupId) && res?.data) setMeetingInfo(res.data);
          })
          .catch(() => {});
      }
    };
    const onHands = (payload) => {
      // Best-effort resync: a transient failure must never become an unhandled rejection.
      if (sameGroup(payload)) void refreshDetail(payload.groupId).catch(() => {});
    };
    const onTurn = (turn) => {
      if (String(turn?.groupId) === String(groupIdRef.current)) {
        setTurns((prev) => mergeTurns(prev, [turn]));
        // A moderator closed OUR turn (end/interrupt) while the recognizer kept running: stop
        // cleanly instead of streaming revisions the server would refuse.
        if (
          recRef.current &&
          activeTurnRef.current != null &&
          String(turn?.turnId) === String(activeTurnRef.current) &&
          turn?.state !== "recording"
        ) {
          void stopSpeaking();
        }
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
    socket.on("groupOfficial", onOfficial);
    socket.on("groupMuteAll", onMuteAll);
    socket.on("groupAllowMics", onAllowMics);
    socket.on("groupMeeting", onMeeting);
    socket.on("groupHands", onHands);
    socket.on("groupTurn", onTurn);
    socket.on("groupMembership", onMembership);
    socket.on("groupJoinRequest", onJoinRequest);
    // The socket can already be connected before this effect attaches. A missed
    // `connect` would leave the admin (and every speaker) outside `groupTurn`.
    if (socket.connected) void onConnect();
    return () => {
      socket.off("connect", onConnect);
      socket.off("disconnect", onDisconnect);
      socket.off("connect_error", onConnectError);
      socket.off("groupFloor", onFloor);
      socket.off("groupOfficial", onOfficial);
      socket.off("groupMuteAll", onMuteAll);
      socket.off("groupAllowMics", onAllowMics);
      socket.off("groupMeeting", onMeeting);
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

  // Live caption catch-up when Socket.IO/`groupTurn` is unavailable. CaptionBoard
  // only renders `turns`, so a dropped realtime channel must not hide speech that
  // the server already accepted.
  useEffect(() => {
    const id = selected?._id ? String(selected._id) : "";
    if (!id) return undefined;
    // Keep catch-up alive while this client is speaking: a connected socket that
    // missed `group:join` would otherwise hide the speaker's own live caption.
    if (connectionStatus === "connected" && !speaking) return undefined;
    let cancelled = false;
    const pull = async () => {
      if (cancelled || String(groupIdRef.current) !== id) return;
      try {
        let cursor = null;
        for (const turn of turnsRef.current) {
          const stamp = turn?.updatedAt || turn?.createdAt;
          if (!stamp) continue;
          if (!cursor || new Date(stamp).getTime() > new Date(cursor.updatedAt).getTime()) {
            cursor = { updatedAt: stamp, id: turn?._id };
          }
        }
        const qs = new URLSearchParams({ limit: "50" });
        if (cursor?.updatedAt) {
          qs.set("sinceUpdatedAt", new Date(cursor.updatedAt).toISOString());
          qs.set("sinceId", String(cursor.id ?? ""));
        }
        const res = await apiFetch(`/groups/${id}/updates?${qs.toString()}`);
        const missed = res?.data?.turns ?? [];
        if (!cancelled && missed.length) setTurns((prev) => mergeTurns(prev, missed));
      } catch {
        /* next tick retries */
      }
    };
    const timer = setInterval(pull, 1000);
    void pull();
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [selected?._id, connectionStatus, speaking]);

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
    // Room mode + host mute/allow stamps + live meeting info.
    officialMode,
    muteAllAt,
    allowMicsAt,
    meetingInfo,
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
    // Show controls: mode toggle + one-tap guest mute/restore (moderator only, re-authorized).
    setOfficialMode,
    muteAllGuests,
    allowGuestMics,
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

