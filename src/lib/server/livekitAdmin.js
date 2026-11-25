// LiveKit RoomService admin calls (Twirp over HTTP), implemented with `fetch` instead of the
// server SDK so the app keeps a single client-side dependency (`livekit-client`).
//
// EVERY function here is BEST-EFFORT and side-band: a meeting must still end, and a member
// must still be removed from the group, when the SFU is unreachable or unconfigured. None of
// them throw, none log a token, and none of them touch message content.
import { mintAdminToken, readLivekitConfig } from "./livekitToken.js";

const TIMEOUT_MS = 4000;

const twirpUrl = (baseUrl, method) =>
  `${baseUrl.replace(/\/$/, "")}/twirp/livekit.RoomService/${method}`;

const postTwirp = async ({ method, body }) => {
  const cfg = readLivekitConfig();
  if (!cfg.configured) return { ok: false, reason: "not_configured" };
  const room = body?.room ? String(body.room) : "";
  if (!room) return { ok: false, reason: "missing_room" };

  let token;
  try {
    token = mintAdminToken({ apiKey: cfg.apiKey, apiSecret: cfg.apiSecret, room });
  } catch {
    return { ok: false, reason: "token_failed" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(twirpUrl(cfg.url, method), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        // The admin token is short-lived, room-scoped and never logged.
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!response.ok) {
      // LiveKit answers Twirp errors as JSON; read only the code, never the body.
      let code = "";
      try {
        const payload = await response.json();
        code = String(payload?.code || "");
      } catch {
        code = "";
      }
      return { ok: false, status: response.status, reason: code || "request_failed" };
    }
    return { ok: true, status: response.status };
  } catch (error) {
    return { ok: false, reason: error?.name === "AbortError" ? "timeout" : "request_failed" };
  } finally {
    clearTimeout(timer);
  }
};

// Force one participant out of the room (member removed / left the group).
export const removeParticipant = async ({ room, identity }) => {
  if (!identity) return { ok: false, reason: "missing_identity" };
  return postTwirp({ method: "RemoveParticipant", body: { room, identity: String(identity) } });
};

// Delete the room itself: everyone is disconnected at once (used by "End meeting").
export const deleteRoom = async ({ room }) => postTwirp({ method: "DeleteRoom", body: { room } });

// Set a participant's PUBLISH PERMISSIONS at the SFU (used by Official mode).
//
// `sources` is the LiveKit `canPublishSources` list: `["camera"]` revokes the microphone,
// `["camera","microphone"]` restores it. Applied through `UpdateParticipant`, so no token
// refresh and no reconnect is needed - the participant simply cannot publish the mic.
export const updateParticipant = async ({ room, identity, sources }) => {
  if (!identity) return { ok: false, reason: "missing_identity" };
  const permission = {
    canPublish: true,
    canSubscribe: true,
    canPublishData: true,
    ...(Array.isArray(sources) && sources.length ? { canPublishSources: sources.map(String) } : {}),
  };
  return postTwirp({
    method: "UpdateParticipant",
    body: { room, identity: String(identity), permission },
  });
};

// Read the participants currently in the room (metadata is used for the roster fallback).
export const listParticipants = async ({ room }) => {
  const cfg = readLivekitConfig();
  if (!cfg.configured) return { ok: false, reason: "not_configured", participants: [] };
  if (!room) return { ok: false, reason: "missing_room", participants: [] };

  let token;
  try {
    token = mintAdminToken({ apiKey: cfg.apiKey, apiSecret: cfg.apiSecret, room: String(room) });
  } catch {
    return { ok: false, reason: "token_failed", participants: [] };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(twirpUrl(cfg.url, "ListParticipants"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ room: String(room) }),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!response.ok) return { ok: false, status: response.status, participants: [] };
    const payload = await response.json().catch(() => ({}));
    const participants = Array.isArray(payload?.participants)
      ? payload.participants.map((p) => ({
          identity: String(p?.identity ?? ""),
          name: p?.name ? String(p.name) : null,
          metadata: p?.metadata ? String(p.metadata) : null,
          state: p?.state ?? null,
        }))
      : [];
    return { ok: true, participants };
  } catch (error) {
    return {
      ok: false,
      reason: error?.name === "AbortError" ? "timeout" : "request_failed",
      participants: [],
    };
  } finally {
    clearTimeout(timer);
  }
};
