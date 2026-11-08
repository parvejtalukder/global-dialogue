// Supported authenticated realtime endpoint for Vercel.
//
// Vercel has no long-lived Socket.IO server: Next.js exposes no upgrade API, and a
// connection is pinned to ONE function instance. So this route upgrades a raw
// WebSocket (via @vercel/functions `upgradeWebSocket`, v3.10.0+) and speaks the
// SAME event names as the local Socket.IO server. Cross-instance delivery is done
// by the realtime bus (Redis Pub/Sub when REALTIME_BUS=redis; in-process
// otherwise).
import { ObjectId } from "mongodb";
import { upgradeWebSocket } from "@vercel/functions";

import { getDB } from "@/lib/server/db";
import { ensureRealtime } from "@/lib/server/realtimeInit";
import { authenticateIdToken } from "@/lib/server/wsAuth";
import { canJoinGroupRoom, groupRoom, userRoom } from "@/lib/realtime/rooms";
import { ensureRealtimeSubscriber } from "@/lib/server/realtimeInit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// MUST be a static literal (Next.js validates segment config statically). A
// WebSocket function stays open for the connection; raise per plan limits
// (default max 300s, GA 800s on Pro) or configure it in vercel.json.
export const maxDuration = 60;

// The optional-dependency indirection is gone: @vercel/functions is a declared
// runtime dependency now, so it is imported statically. The check below only
// guards against an unexpectedly OLD installed version (never hides a missing
// package: a missing package fails the build instead).
const json = (data, status) => Response.json(data, { status });

const tokenFromUrl = (url) => {
  try {
    return new URL(url).searchParams.get("token");
  } catch {
    return null;
  }
};

export async function GET(request) {
  if (typeof upgradeWebSocket !== "function") {
    return json(
      {
        success: false,
        code: "realtime_unavailable",
        message: "The installed @vercel/functions does not export upgradeWebSocket (needs >= 3.10.0).",
      },
      501
    );
  }

  const bus = await ensureRealtime();
  await ensureRealtimeSubscriber();

  const handler = async (ws, ctx) => {
    const socketId = `ws-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const send = (event, payload) => {
      try {
        ws.send?.(JSON.stringify({ event, payload }));
      } catch {
        // socket already closed
      }
    };
    let userId = null;

    // 1) AUTHENTICATE before registering anything.
    try {
      const token = tokenFromUrl(ctx?.request?.url ?? request.url);
      const user = await authenticateIdToken(token);
      userId = String(user._id);
    } catch {
      send("unauthorized", { code: "unauthorized" });
      try {
        ws.close?.(4401, "unauthorized");
      } catch {
        // ignore
      }
      return;
    }

    bus.registry.add({ id: socketId, userId, emit: send });
    bus.registry.join(socketId, userRoom(userId));
    send("ready", { userId });

    // 2) Group subscriptions are authorized SERVER-SIDE on every join (a client
    //    may never assert membership/role/room).
    ws.on?.("message", async (raw) => {
      let msg = null;
      try {
        msg = JSON.parse(typeof raw === "string" ? raw : raw?.toString?.("utf8") ?? "{}");
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "ping") return send("pong", {});
      if (msg.type === "group:leave") {
        if (msg.groupId) bus.registry.leave(socketId, groupRoom(msg.groupId));
        return;
      }
      if (msg.type === "group:join") {
        const groupId = String(msg.groupId || "");
        if (!ObjectId.isValid(groupId)) return send("group:join:ack", { ok: false, error: "invalid_group" });
        try {
          const db = await getDB();
          const [user, membership] = await Promise.all([
            db.collection("users").findOne({ _id: new ObjectId(userId) }),
            db.collection("group_members").findOne({
              groupId: new ObjectId(groupId),
              userId: new ObjectId(userId),
              status: "active",
            }),
          ]);
          if (!canJoinGroupRoom({ membership, isSystemAdmin: user?.role === "admin" })) {
            return send("group:join:ack", { ok: false, error: "forbidden" });
          }
          bus.registry.join(socketId, groupRoom(groupId));
          send("group:join:ack", { ok: true });
        } catch {
          send("group:join:ack", { ok: false, error: "error" });
        }
      }
    });

    ws.on?.("close", () => bus.registry.remove(socketId));
  };

  try {
    // `await` matters: on a runtime without upgrade support the SDK rejects
    // asynchronously, so a plain `return` would surface as an unhandled 500.
    return await upgradeWebSocket(handler);
  } catch {
    // Local dev (and any runtime without WebSocket-upgrade support): fail clearly
    // instead of a 500 with a stack trace. The local Socket.IO server is used.
    return json(
      {
        success: false,
        code: "realtime_runtime_unsupported",
        message:
          "This runtime does not support WebSocket upgrades. Use the local Socket.IO server (npm run dev) or deploy on a Vercel runtime with Fluid compute.",
      },
      501
    );
  }
}
