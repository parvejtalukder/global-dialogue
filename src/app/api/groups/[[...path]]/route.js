import { verifyFirebaseToken } from "@/lib/server/auth";
import { handleApiError, ApiError, json } from "@/lib/server/http";
import { groupService } from "@/lib/server/groupsFactory";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Consolidated, server-authorized group API.
// POST/GET/PATCH/DELETE /api/groups/[[...path]] — the OPTIONAL catch-all also
// matches the BASE path /api/groups (path defaults to []).
// The authenticated actor is ALWAYS resolved from the token; the request body is
// never trusted for identity, roles, receiver lists, or languages.
const readBody = async (request) => request.json().catch(() => ({}));

const dispatch = async ({ method, path, actor, body, request, query = {} }) => {
  const svc = groupService();
  const [groupId, section, ...rest] = path;

  // /api/groups
  if (!groupId) {
    if (method === "POST") return { status: 201, data: await svc.createGroup({ actor, name: body.name, description: body.description, rules: body.rules, imageUrl: body.imageUrl }) };
    if (method === "GET") return { data: { groups: await svc.listDiscoverable({ actor }) } };
    throw new ApiError(405, "Method not allowed.");
  }

  // /api/groups/[groupId]
  if (!section) {
    if (method === "GET") return { data: await svc.getGroup({ actor, groupId }) };
    if (method === "PATCH") return { data: await svc.updateGroup({ actor, groupId, patch: body }) };
    throw new ApiError(405, "Method not allowed.");
  }

  if (section === "join-requests") {
    if (!rest[0]) {
      if (method === "POST") return { status: 201, data: await svc.requestJoin({ actor, groupId }) };
      if (method === "GET") return { data: { requests: await svc.listJoinRequests({ actor, groupId }) } };
    } else if (method === "POST") {
      return { data: await svc.decideJoinRequest({ actor, groupId, requestId: rest[0], approve: body.approve !== false }) };
    }
    throw new ApiError(405, "Method not allowed.");
  }

  if (section === "leave" && method === "POST") return { data: await svc.leaveGroup({ actor, groupId }) };

  if (section === "members") {
    if (!rest[0] && method === "GET") return { data: { members: await svc.listMembers({ actor, groupId }) } };
    if (rest[0] && method === "DELETE") return { data: await svc.removeMember({ actor, groupId, userId: rest[0] }) };
    throw new ApiError(405, "Method not allowed.");
  }

  if (section === "admins" && method === "POST") {
    return { data: await svc.assignGroupAdmin({ actor, groupId, userId: body.userId, on: body.on !== false }) };
  }

  if (section === "hands") {
    if (method === "GET") return { data: { hands: await svc.listHands({ actor, groupId }) } };
    // POST /hands            -> raise my own hand
    // POST /hands/clear      -> ADMIN: clear the whole queue
    if (method === "POST") {
      if (rest[0] === "clear") return { data: await svc.clearHands({ actor, groupId }) };
      return { data: await svc.raiseHand({ actor, groupId }) };
    }
    // DELETE /hands          -> lower my own hand
    // DELETE /hands/<userId> -> ADMIN: drop another member from the queue
    if (method === "DELETE") {
      if (rest[0]) return { data: await svc.lowerHandOf({ actor, groupId, userId: rest[0] }) };
      return { data: await svc.lowerHand({ actor, groupId }) };
    }
    throw new ApiError(405, "Method not allowed.");
  }

  // ADMIN: per-turn duration cap (0 = off), clamped server-side.
  if (section === "turn-limit" && method === "POST") {
    return { data: await svc.setTurnLimit({ actor, groupId, turnLimitMs: body.turnLimitMs }) };
  }

  if (section === "floor") {
    if (!rest[0] && method === "POST") return { data: await svc.grantFloor({ actor, groupId, userId: body.userId }) };
    if (rest[0] === "end" && method === "POST") return { data: await svc.endTurn({ actor, groupId, turnId: body.turnId }) };
    if (rest[0] === "transfer" && method === "POST") return { data: await svc.transferFloor({ actor, groupId, turnId: body.turnId, toUserId: body.toUserId }) };
    throw new ApiError(405, "Method not allowed.");
  }

  if (section === "turns") {
    if (!rest[0]) {
      if (method === "POST") return { status: 201, data: await svc.startRecording({ actor, groupId, turnId: body.turnId, sessionId: body.sessionId }) };
      if (method === "GET") return { data: { turns: await svc.listTurns({ actor, groupId, limit: Number(body.limit) || 50 }) } };
    } else if (rest[0] && !rest[1] && method === "PATCH") {
      return { data: await svc.snapshot({ actor, groupId, turnId: rest[0], sessionId: body.sessionId, revision: body.revision, originalText: body.originalText }) };
    } else if (rest[1] === "finalize" && method === "POST") {
      return { data: await svc.finalizeTurn({ actor, groupId, turnId: rest[0], sessionId: body.sessionId, revision: body.revision, originalText: body.originalText }) };
    } else if (rest[1] === "interrupt" && method === "POST") {
      return { data: await svc.interruptTurn({ actor, groupId, turnId: rest[0] }) };
    } else if (rest[1] === "heartbeat" && method === "POST") {
      return { data: await svc.heartbeat({ actor, groupId, turnId: rest[0], sessionId: body.sessionId }) };
    }
    throw new ApiError(405, "Method not allowed.");
  }

  if (section === "updates" && method === "GET") {
    // Bounded catch-up after a reconnect. Cursor is (updatedAt, id) so updates to
    // EXISTING turns are recovered too; `sinceTurnId` kept as a legacy fallback.
    return {
      data: await svc.listTurnsSince({
        actor,
        groupId,
        sinceUpdatedAt: query.sinceUpdatedAt,
        sinceId: query.sinceId,
        sinceTurnId: query.sinceTurnId,
        limit: query.limit,
      }),
    };
  }

  if (section === "history-language" && method === "POST") {
    return { data: await svc.generateHistoryLanguage({ actor, groupId, language: body.language, limit: body.limit }) };
  }

  throw new ApiError(404, "Unknown group operation.");
};

const handle = async (request, { params }) => {
  try {
    const { path = [] } = await params;
    const query = Object.fromEntries(new URL(request.url).searchParams);
    const { uid } = await verifyFirebaseToken(request);
    const actor = await groupService().loadActor(uid);
    const body = request.method === "GET" ? {} : await readBody(request);
    const result = await dispatch({ method: request.method, path, actor, body, request, query });
    return json({ success: true, ...(result.data ? { data: result.data } : {}), ...(result.data && result.data.groups ? { groups: result.data.groups } : {}) }, result.status || 200);
  } catch (error) {
    return handleApiError(error);
  }
};

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
